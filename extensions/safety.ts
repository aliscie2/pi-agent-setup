import { appendFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_CONFIG_PATH = join(homedir(), ".pi", "agent", "safety.json");
const DEFAULT_LOG_PATH = join(homedir(), ".pi", "agent", "safety.log");

interface SafetyConfig {
	enabled: boolean;
	block_patterns: string[];
	destructive_words: string[];
	destructive_context_words: string[];
	destructive_description_ttl_ms: number;
	ui_intercept_tools: string[];
	screenshot_describe_tool: string;
	destructive_dialog_window_ms: number;
	loop_threshold: number;
	loop_window_ms: number;
	loop_max_recent: number;
	log_path: string;
	allow_overrides: string[];
}

type ApiSafetyDecision = { allowed: boolean; reason?: string };

const DEFAULT_CONFIG: SafetyConfig = {
	enabled: true,
	block_patterns: [
		"\\brm\\s+-rf\\s+(/|~|\\$HOME|\\.\\./|/Users)",
		"\\bgit\\s+push\\s+--force\\b",
		"\\bgit\\s+push\\s+--force-with-lease\\b",
		"(^|[;&|`\\n]|\\s)sudo\\b",
		"\\bchmod\\s+777\\b",
		">\\s*/dev/sd[a-z]",
		"\\bdd\\s+if=",
		"\\beval\\s+\\$\\((curl|wget)\\b",
		"\\bcurl\\b[^|]*\\|\\s*(bash|sh|zsh)\\b",
		"\\bwget\\b[^|]*\\|\\s*(bash|sh|zsh)\\b",
		":\\(\\)\\{:\\|:&\\};:",
		"\\b(launchctl|systemctl)\\b.*\\b(unload|disable)\\b.*(/System|/Library/LaunchAgents|~/Library/LaunchAgents)",
		"(~|/Users/[^/]+)/Library/(Mail|Messages|Application Support/com\\.apple\\.TCC)",
	],
	destructive_words: [
		"Empty Trash",
		"Move to Trash",
		"Erase Disk",
		"Erase Volume",
		"Reset to Factory",
		"Delete Account",
		"Delete Forever",
		"Wipe Device",
	],
	destructive_context_words: [
		"Are you sure",
		"This cannot be undone",
		"Permanently delete",
		"confirm",
	],
	destructive_description_ttl_ms: 30000,
	ui_intercept_tools: [
		"macos_click",
		"macos_vlm_click_target",
		"macos_click_button",
		"macos_press_key",
		"macos_type_text",
	],
	screenshot_describe_tool: "qwen_vlm_describe_screen",
	destructive_dialog_window_ms: 2000,
	loop_threshold: 3,
	loop_window_ms: 30000,
	loop_max_recent: 10,
	log_path: DEFAULT_LOG_PATH,
	allow_overrides: [],
};

interface CompiledPattern {
	source: string;
	regex: RegExp;
}

interface RecentCall {
	tool: string;
	hash: string;
	at: number;
}

interface SafetyState {
	config: SafetyConfig;
	compiledBash: CompiledPattern[];
	recentCalls: RecentCall[];
	/** Pattern sources allowed once (consumed on next match). */
	pendingOverrides: Set<string>;
	/** Pending dryRun-first for destructive UI: keyed by `${tool}:${inputHash}`. */
	dryRunRequired: Set<string>;
	/** Last destructive dialog timestamp (ms epoch) seen via screenshot description. */
	lastDestructiveDialogAt: number | undefined;
	/** Cached most-recent screenshot description text. */
	lastScreenDescription: string;
	/** Timestamp (ms epoch) of when lastScreenDescription was captured. */
	lastScreenDescriptionAt: number | undefined;
}

function hashInput(input: unknown): string {
	return createHash("sha256").update(JSON.stringify(input ?? null)).digest("hex").slice(0, 16);
}

function compilePatterns(sources: string[]): CompiledPattern[] {
	const out: CompiledPattern[] = [];
	for (const src of sources) {
		try {
			out.push({ source: src, regex: new RegExp(src) });
		} catch {
			// Skip invalid regex; do not crash the agent.
		}
	}
	return out;
}

async function loadConfig(path = DEFAULT_CONFIG_PATH): Promise<SafetyConfig> {
	try {
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw) as Partial<SafetyConfig>;
		return { ...DEFAULT_CONFIG, ...parsed };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

async function logBlock(
	logPath: string,
	entry: { ts: string; tool: string; input_hash: string; reason: string; allowed_via_override: boolean },
) {
	try {
		await appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// Logging failures must never block the agent.
	}
}

/**
 * Extract the LEADING command tokens for sudo / fork-bomb-like detection.
 *
 * Splits on shell separators (; && || | `) and trims whitespace.
 * A pattern only matches if it appears as the first token of any chunk.
 */
export function shellChunks(command: string): string[] {
	return command
		.split(/(?:;|&&|\|\||\||`|\n)/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);
}

/**
 * Decide whether a bash command should be blocked.
 *
 * Returns the matching pattern source on block, otherwise undefined.
 * Honors `pendingOverrides`: a matched pattern present in the override set is consumed
 * (removed from the set) and the call is allowed through.
 */
export function evaluateBashCommand(
	command: string,
	patterns: CompiledPattern[],
	pendingOverrides: Set<string>,
): { blocked: boolean; pattern?: string; allowedViaOverride: boolean } {
	if (!command || typeof command !== "string") return { blocked: false, allowedViaOverride: false };

	// rm -rf ./node_modules false-positive guard: only block when path starts with /, ~, /Users, $HOME, or escapes via ../
	for (const p of patterns) {
		if (!p.regex.test(command)) continue;

		// Refine sudo: only block if it's the leading token of any shell chunk
		if (p.source.includes("sudo")) {
			const leading = shellChunks(command).some((c) => /^sudo\b/.test(c));
			if (!leading) continue;
		}

		if (pendingOverrides.has(p.source)) {
			pendingOverrides.delete(p.source);
			return { blocked: false, pattern: p.source, allowedViaOverride: true };
		}
		return { blocked: true, pattern: p.source, allowedViaOverride: false };
	}
	return { blocked: false, allowedViaOverride: false };
}

/**
 * Detect destructive words in screen description text.
 * Word boundary check is case-insensitive but exact-phrase for multi-word entries.
 */
export function containsDestructiveWord(text: string, words: string[]): string | undefined {
	if (!text) return undefined;
	const haystack = text.toLowerCase();
	for (const w of words) {
		if (haystack.includes(w.toLowerCase())) return w;
	}
	return undefined;
}

function isLoopRepeat(
	recent: RecentCall[],
	tool: string,
	hash: string,
	threshold: number,
	windowMs: number,
	now: number,
): boolean {
	if (threshold < 2) return false;
	let consecutive = 0;
	// Walk backwards; count consecutive identical (tool, hash) within window.
	for (let i = recent.length - 1; i >= 0; i--) {
		const r = recent[i];
		if (now - r.at > windowMs) break;
		if (r.tool === tool && r.hash === hash) {
			consecutive++;
			if (consecutive + 1 >= threshold) return true; // +1 for the current call
		} else {
			break;
		}
	}
	return false;
}

function pushRecent(state: SafetyState, tool: string, hash: string, now: number) {
	state.recentCalls.push({ tool, hash, at: now });
	const cutoff = now - state.config.loop_window_ms;
	while (state.recentCalls.length > state.config.loop_max_recent || (state.recentCalls[0] && state.recentCalls[0].at < cutoff)) {
		state.recentCalls.shift();
	}
}

function getBashCommand(event: ToolCallEvent): string | undefined {
	if (event.toolName !== "bash") return undefined;
	const input = event.input as { command?: unknown };
	return typeof input.command === "string" ? input.command : undefined;
}

function isUiInterceptTool(state: SafetyState, toolName: string): boolean {
	return state.config.ui_intercept_tools.includes(toolName);
}

function getPressedKey(event: ToolCallEvent): string | undefined {
	if (event.toolName !== "macos_press_key") return undefined;
	const input = event.input as { key?: unknown };
	return typeof input.key === "string" ? input.key.toLowerCase() : undefined;
}

function uiInputHasDryRun(event: ToolCallEvent): boolean {
	const input = event.input as { dryRun?: unknown };
	return input.dryRun === true;
}

function buildSyntheticResultText(reason: string): string {
	return [
		"[safety] Tool call was BLOCKED by the safety extension.",
		`reason: ${reason}`,
		"",
		"DO NOT retry this same tool call — it will keep being blocked.",
		"Either: (a) try a fundamentally different approach, OR (b) STOP and report the block to the user so they can override with `/safety allow_once <pattern>` or rephrase the request.",
		"Do not loop. Do not repeat. Stop after one block of the same kind.",
	].join("\n");
}

export function createSafetyState(config: SafetyConfig): SafetyState {
	return {
		config,
		compiledBash: compilePatterns(config.block_patterns),
		recentCalls: [],
		pendingOverrides: new Set(config.allow_overrides ?? []),
		dryRunRequired: new Set<string>(),
		lastDestructiveDialogAt: undefined,
		lastScreenDescription: "",
		lastScreenDescriptionAt: undefined,
	};
}

export default async function safetyExtension(pi: ExtensionAPI) {
	const config = await loadConfig();
	const state = createSafetyState(config);

	if (!state.config.enabled) {
		delete (globalThis as any).__piSafetyCheckBash;
		pi.on("session_start", (_e, ctx) => {
			ctx.ui.setStatus("safety", "safety: DISABLED");
		});
		return;
	}

	(globalThis as any).__piSafetyCheckBash = (command: string): ApiSafetyDecision => {
		const verdict = evaluateBashCommand(command, state.compiledBash, state.pendingOverrides);
		if (verdict.allowedViaOverride) {
			return { allowed: true, reason: `allowed once by safety override: ${verdict.pattern}` };
		}
		if (verdict.blocked) {
			return { allowed: false, reason: `blocked by safety pattern: ${verdict.pattern}` };
		}
		return { allowed: true };
	};

	pi.on("session_start", (_e, ctx) => {
		ctx.ui.setStatus(
			"safety",
			`safety: ${state.compiledBash.length} patterns, loop=${state.config.loop_threshold}/${state.config.loop_window_ms}ms`,
		);
	});

	// Reset loop counter on user input so the user can re-issue a previously-looping prompt.
	pi.on("input", (_event) => {
		state.recentCalls = [];
		return { action: "continue" };
	});

	// Cache screenshot description text so UI intercepts can react to destructive dialogs.
	pi.on("tool_result", (event: ToolResultEvent) => {
		if (event.toolName !== state.config.screenshot_describe_tool) return;
		const text = event.content
			.map((c) => (c.type === "text" ? c.text : ""))
			.join("\n")
			.toLowerCase();
		state.lastScreenDescription = text;
		state.lastScreenDescriptionAt = Date.now();
		const hit = containsDestructiveWord(text, state.config.destructive_words);
		if (hit) {
			state.lastDestructiveDialogAt = Date.now();
		}
	});

	pi.on("tool_call", async (event: ToolCallEvent, _ctx): Promise<ToolCallEventResult | void> => {
		const now = Date.now();
		const tool = event.toolName;
		const inputHash = hashInput(event.input);

		// 1. Loop guard (applies to ALL tools)
		if (isLoopRepeat(state.recentCalls, tool, inputHash, state.config.loop_threshold, state.config.loop_window_ms, now)) {
			const reason = `loop guard: same call repeated ${state.config.loop_threshold} times`;
			await logBlock(state.config.log_path, {
				ts: new Date(now).toISOString(),
				tool,
				input_hash: inputHash,
				reason,
				allowed_via_override: false,
			});
			pi.appendEntry("safety_block", { tool, input_hash: inputHash, reason });
			pi.sendMessage({
				customType: "safety_block_notice",
				content: buildSyntheticResultText(reason),
				display: "visible",
			});
			return { block: true, reason };
		}
		// Record AFTER loop check (so repeats accumulate but the current call still counts toward future detection).
		pushRecent(state, tool, inputHash, now);

		// 2. Bash blocklist
		const bashCmd = getBashCommand(event);
		if (bashCmd !== undefined) {
			const verdict = evaluateBashCommand(bashCmd, state.compiledBash, state.pendingOverrides);
			if (verdict.allowedViaOverride && verdict.pattern) {
				await logBlock(state.config.log_path, {
					ts: new Date(now).toISOString(),
					tool,
					input_hash: inputHash,
					reason: `allow_once override consumed for pattern: ${verdict.pattern}`,
					allowed_via_override: true,
				});
				return;
			}
			if (verdict.blocked && verdict.pattern) {
				const reason = `bash blocked by safety pattern: ${verdict.pattern}`;
				await logBlock(state.config.log_path, {
					ts: new Date(now).toISOString(),
					tool,
					input_hash: inputHash,
					reason,
					allowed_via_override: false,
				});
				pi.appendEntry("safety_block", { tool, input_hash: inputHash, reason, command: bashCmd });
				pi.sendMessage({
					customType: "safety_block_notice",
					content: buildSyntheticResultText(reason),
					display: "visible",
				});
				return { block: true, reason };
			}
		}

		// 3. UI intercept
		if (isUiInterceptTool(state, tool)) {
			// 3a. Destructive-dialog Enter/Return block (within window of last destructive description)
			if (tool === "macos_press_key") {
				const key = getPressedKey(event);
				if (
					(key === "return" || key === "enter") &&
					state.lastDestructiveDialogAt !== undefined &&
					now - state.lastDestructiveDialogAt <= state.config.destructive_dialog_window_ms
				) {
					const reason = `destructive dialog: blocked ${key} within ${state.config.destructive_dialog_window_ms}ms of dialog mentioning ${state.config.destructive_words.join("/")}`;
					await logBlock(state.config.log_path, {
						ts: new Date(now).toISOString(),
						tool,
						input_hash: inputHash,
						reason,
						allowed_via_override: false,
					});
					pi.appendEntry("safety_block", { tool, input_hash: inputHash, reason });
					pi.sendMessage({
						customType: "safety_block_notice",
						content: buildSyntheticResultText(reason),
						display: "visible",
					});
					return { block: true, reason };
				}
			}

			// 3b. Click/type into a screen showing destructive words: require dryRun first.
			// Only trigger if BOTH a destructive_word AND a destructive_context_word are present
			// in the most recent VLM description, AND that description is fresh (within TTL).
			// This avoids false positives like menu-bar "Format" appearing on every screen.
			const descAgeMs = state.lastScreenDescriptionAt !== undefined ? now - state.lastScreenDescriptionAt : Number.POSITIVE_INFINITY;
			const descFresh = descAgeMs <= state.config.destructive_description_ttl_ms;
			const destructiveHit = descFresh ? containsDestructiveWord(
				state.lastScreenDescription,
				state.config.destructive_words,
			) : undefined;
			const contextHit = descFresh && destructiveHit ? containsDestructiveWord(
				state.lastScreenDescription,
				state.config.destructive_context_words,
			) : undefined;
			if (destructiveHit && contextHit && tool !== "macos_press_key") {
				const dryRunKey = `${tool}:${inputHash}`;
				if (uiInputHasDryRun(event)) {
					// The dryRun call IS allowed; remember it so the next (non-dryRun) call with same hash-minus-dryRun is allowed.
					// We index without the dryRun field so the second (real) call matches.
					const noDryRunInput = { ...event.input } as Record<string, unknown>;
					delete noDryRunInput.dryRun;
					state.dryRunRequired.add(`${tool}:${hashInput(noDryRunInput)}`);
					return;
				}
				if (state.dryRunRequired.has(dryRunKey)) {
					state.dryRunRequired.delete(dryRunKey);
					return;
				}
				const reason = `destructive UI: screen mentions "${destructiveHit}". Call with dryRun:true first, then repeat to confirm.`;
				await logBlock(state.config.log_path, {
					ts: new Date(now).toISOString(),
					tool,
					input_hash: inputHash,
					reason,
					allowed_via_override: false,
				});
				pi.appendEntry("safety_block", { tool, input_hash: inputHash, reason });
				pi.sendMessage({
					customType: "safety_block_notice",
					content: buildSyntheticResultText(reason),
					display: "visible",
				});
				return { block: true, reason };
			}
		}
	});

	// /safety allow_once <pattern> — admin escape hatch
	pi.registerCommand("safety", {
		description: "Safety extension controls. Usage: /safety allow_once <pattern_source> | /safety status | /safety reset",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed || trimmed === "status") {
				ctx.ui.notify(
					[
						`patterns: ${state.compiledBash.length}`,
						`pending overrides: ${[...state.pendingOverrides].join(", ") || "(none)"}`,
						`recent calls: ${state.recentCalls.length}`,
						`dryRun-required pending: ${state.dryRunRequired.size}`,
						`log: ${state.config.log_path}`,
					].join("  "),
					"info",
				);
				return;
			}
			if (trimmed === "reset") {
				state.recentCalls = [];
				state.pendingOverrides.clear();
				state.dryRunRequired.clear();
				ctx.ui.notify("safety: state cleared", "info");
				return;
			}
			const m = /^allow_once\s+(.+)$/.exec(trimmed);
			if (!m) {
				ctx.ui.notify(
					"safety: usage — /safety allow_once <pattern_source> | /safety status | /safety reset",
					"warning",
				);
				return;
			}
			const pattern = m[1].trim();
			state.pendingOverrides.add(pattern);
			ctx.ui.notify(`safety: pattern "${pattern}" allowed for the next matching call`, "info");
		},
	});
}

// ---------------------------------------------------------------------------
// Test surface (used by adjacent tests; not part of the public extension API)
// ---------------------------------------------------------------------------
export const __test = {
	DEFAULT_CONFIG,
	compilePatterns,
	evaluateBashCommand,
	containsDestructiveWord,
	isLoopRepeat,
	shellChunks,
	hashInput,
	createSafetyState,
};
