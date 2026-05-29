import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Local copy of the extractFirstJson helper from macos-ui.ts (avoids cross-extension relative-import friction). */
function extractFirstJson(text: string): unknown {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
	const candidate = fenced ?? text;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) return undefined;
	try {
		return JSON.parse(candidate.slice(start, end + 1));
	} catch {
		return undefined;
	}
}

interface ClassifierConfig {
	enabled: boolean;
	model: string;
	baseUrl: string;
	threshold: number;
	auto_dispatch: boolean;
	timeout_ms: number;
	max_tokens: number;
	categories: string[];
	override_patterns: Record<string, string>;
}

const DEFAULT_CONFIG: ClassifierConfig = {
	enabled: true,
	model: `${process.env.HOME}/.cache/huggingface/hub/Qwen3.6-35B-A3B-4bit`,
	baseUrl: "http://127.0.0.1:8080/v1",
	threshold: 0.7,
	auto_dispatch: false,
	timeout_ms: 8000,
	max_tokens: 512,
	categories: [
		"pii_pipeline",
		"tauri_deploy",
		"frontend_ui",
		"backend_canister",
		"screen_automation",
		"service_ops",
		"video_caption",
		"domain_logic",
		"code_review",
		"other",
	],
	override_patterns: {},
};

const CATEGORY_EXAMPLES: Record<string, string> = {
	pii_pipeline: "PreRedact pipeline, PII detection, GT trials, training RoBERTa/PIIranha/GLiNER, judge step, NER false positives",
	tauri_deploy: "Tauri dmg/pkg signing, notarization, /deployment skill, preflight, staging/production deploy, pulse-check, release",
	frontend_ui: "Svelte/React editor, Plate.js, Radix UI, dropdowns, modals, undo/redo, CSS layout, frontend component refactor",
	backend_canister: "ICP canister, dfx, vetKD, identity, local replica, motoko/rust canister, DFX network config",
	screen_automation: "macOS clicks, screenshots, Safari/Settings, peekaboo, cliclick, desktop UI control, what is on screen",
	service_ops: "GroqTalk hotkey, mlx_audio TTS, mlx_lm Qwen server, MLX mesh peer, signing certs, local services on 127.0.0.1",
	video_caption: "audio-ab, STT corrections/glossary, ffmpeg CRF/render, captions, audio comparison",
	domain_logic: "Rservora bookings, reservation conflict, fixtures, business-logic test, domain model bug",
	code_review: "review commit/PR, root fix vs workaround, /simplify, /custom-review, code quality critique",
	other: "anything that does not clearly fit the above",
};

async function loadConfigAsync(): Promise<ClassifierConfig> {
	try {
		const path = join(homedir(), ".pi", "agent", "classifier.json");
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw) as Partial<ClassifierConfig>;
		return { ...DEFAULT_CONFIG, ...parsed };
	} catch {
		return DEFAULT_CONFIG;
	}
}

interface Classification {
	category: string;
	confidence: number;
	reason: string;
	source: "override" | "qwen" | "fallback";
}

const sessionCache = new Map<string, Classification>();
let lastPrompt: string | undefined;
let lastClassification: Classification | undefined;
let subagentsReady = false;

function hashPrompt(text: string) {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

function checkOverride(prompt: string, config: ClassifierConfig): Classification | undefined {
	for (const [pattern, category] of Object.entries(config.override_patterns ?? {})) {
		try {
			if (new RegExp(pattern).test(prompt) && config.categories.includes(category)) {
				return { category, confidence: 1, reason: `override pattern ${pattern}`, source: "override" };
			}
		} catch {
			// invalid regex; skip
		}
	}
	return undefined;
}

function buildClassifierPrompt(prompt: string, config: ClassifierConfig): { system: string; user: string } {
	const categoryLines = config.categories
		.map((c) => `- ${c}: ${CATEGORY_EXAMPLES[c] ?? "(no example)"}`)
		.join("\n");
	const system =
		[
			"You are a routing classifier for a developer's local coding agent.",
			"Pick exactly one category from the list. Reply with strict JSON only.",
			"Categories:",
			categoryLines,
			'Schema: {"category":"<name>","confidence":0.0..1.0,"reason":"<short>"}',
			"If unsure, return category=other with low confidence.",
		].join("\n");
	// Truncate very long prompts; we only need the first chunk for classification.
	const truncated = prompt.length > 800 ? `${prompt.slice(0, 800)}\n...[truncated]` : prompt;
	const user = `Classify this user message:\n---\n${truncated}\n---`;
	return { system, user };
}

async function classifyWithQwen(prompt: string, config: ClassifierConfig): Promise<Classification | undefined> {
	const { system, user } = buildClassifierPrompt(prompt, config);
	const payload = {
		model: config.model,
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
		max_tokens: Math.max(256, Math.min(config.max_tokens, 1024)),
		temperature: 0.2,
		frequency_penalty: 0.5,
		stream: false,
	};
	let response: Response;
	try {
		response = await fetch(`${config.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(config.timeout_ms),
		});
	} catch {
		return undefined;
	}
	if (!response.ok) {
		return undefined;
	}
	let body: string;
	try {
		body = await response.text();
	} catch {
		return undefined;
	}
	let parsedBody: any;
	try {
		parsedBody = JSON.parse(body);
	} catch {
		return undefined;
	}
	const content = String(parsedBody?.choices?.[0]?.message?.content ?? "").trim();
	if (!content) return undefined;
	const json = extractFirstJson(content) as { category?: unknown; confidence?: unknown; reason?: unknown } | undefined;
	if (!json) return undefined;
	const category = typeof json.category === "string" ? json.category : "";
	const confidence = typeof json.confidence === "number" ? json.confidence : 0;
	const reason = typeof json.reason === "string" ? json.reason.slice(0, 200) : "";
	if (!config.categories.includes(category)) {
		return { category: "other", confidence: 0.3, reason: `model returned unknown category "${category}"`, source: "fallback" };
	}
	return {
		category,
		confidence: Math.max(0, Math.min(1, confidence)),
		reason,
		source: "qwen",
	};
}

async function classify(prompt: string, config: ClassifierConfig): Promise<Classification | undefined> {
	const override = checkOverride(prompt, config);
	if (override) return override;
	const key = hashPrompt(prompt);
	const cached = sessionCache.get(key);
	if (cached) return cached;
	const result = await classifyWithQwen(prompt, config);
	if (result) sessionCache.set(key, result);
	return result;
}

function maybeDispatchSubagent(
	pi: ExtensionAPI,
	classification: Classification,
	prompt: string,
	config: ClassifierConfig,
): boolean {
	if (!config.auto_dispatch) return false;
	if (classification.confidence < config.threshold) return false;
	if (!subagentsReady) return false;
	try {
		pi.events.emit("subagents:rpc:spawn", {
			agent: classification.category,
			prompt,
			source: "classifier",
			confidence: classification.confidence,
			reason: classification.reason,
		});
		return true;
	} catch {
		return false;
	}
}

export default async function classifierExtension(pi: ExtensionAPI) {
	let config = await loadConfigAsync();

	// Track readiness signal from pi-subagents (https://github.com/tintinweb/pi-subagents)
	pi.events.on("subagents:ready", () => {
		subagentsReady = true;
	});
	pi.events.on("subagents:shutdown", () => {
		subagentsReady = false;
	});

	pi.on("session_start", async (_event, ctx) => {
		config = await loadConfigAsync();
		if (!config.enabled) {
			ctx.ui.setStatus("classifier", "classifier disabled");
			return;
		}
		ctx.ui.setStatus(
			"classifier",
			`classifier on (${config.model}, auto_dispatch=${config.auto_dispatch})`,
		);
	});

	pi.on("before_agent_start", async (event) => {
		if (!config.enabled) return {};
		const prompt = (event.prompt ?? "").trim();
		if (!prompt) return {};
		const classification = await classify(prompt, config);
		if (!classification) return {};
		lastPrompt = prompt;
		lastClassification = classification;

		if (maybeDispatchSubagent(pi, classification, prompt, config)) {
			return {
				systemPrompt:
					`${event.systemPrompt}\n\n[classifier] Dispatched to subagent "${classification.category}" ` +
					`(confidence ${classification.confidence.toFixed(2)}, ${classification.source}).`,
			};
		}

		const hint =
			`This message looks like ${classification.category} work ` +
			`(confidence ${classification.confidence.toFixed(2)}). ` +
			`Consider invoking the ${classification.category} specialist via /run ${classification.category} if it fits. ` +
			`Reason: ${classification.reason}`;
		return { systemPrompt: `${event.systemPrompt}\n\n[classifier] ${hint}` };
	});

	pi.registerCommand("classify", {
		description: "Re-classify the most recent user message and print the result.",
		async handler(args, ctx) {
			const prompt = args.trim() || lastPrompt;
			if (!prompt) {
				ctx.ui.notify("classifier: no recent prompt; pass text after /classify", "warning");
				return;
			}
			const result = await classify(prompt, config);
			if (!result) {
				ctx.ui.notify("classifier: Qwen call failed or returned no parseable JSON", "error");
				return;
			}
			lastClassification = result;
			const lines = [
				`category: ${result.category}`,
				`confidence: ${result.confidence.toFixed(2)}`,
				`source: ${result.source}`,
				`reason: ${result.reason}`,
				`subagents_ready: ${subagentsReady}`,
				`auto_dispatch: ${config.auto_dispatch}`,
				`prompt: ${prompt.length > 120 ? `${prompt.slice(0, 120)}...` : prompt}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

export const __test = {
	hashPrompt,
	checkOverride,
	buildClassifierPrompt,
	classify,
	getLastClassification: () => lastClassification,
	clearCache: () => sessionCache.clear(),
	DEFAULT_CONFIG,
};
