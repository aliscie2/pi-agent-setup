import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

const DEFAULT_CONFIG_PATH = join(homedir(), ".pi", "agent", "screen-tracker.json");
const DEFAULT_HISTORY_DIR = join(homedir(), ".pi", "agent", "screen-history");
const DEFAULT_SENSITIVE_APPS = ["1Password", "Bitwarden", "Keychain Access", "System Settings"];
const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_MAX_FRAMES = 20;
const FINGERPRINT_DOWNSAMPLE = 64;

const qwenVlmBaseUrl = process.env.PI_QWEN_VLM_BASE_URL ?? "http://127.0.0.1:8080/v1";
const qwenVlmModel =
	process.env.PI_QWEN_VLM_MODEL ?? `${process.env.HOME}/.cache/huggingface/hub/Qwen3.6-35B-A3B-4bit`;

interface Frame {
	path: string;
	timestamp: number;
	fingerprint: string;
	frontmostApp: string;
}

interface TrackerConfig {
	enabled: boolean;
	interval_ms: number;
	max_frames: number;
	sensitive_apps: string[];
	history_dir: string;
}

interface TrackerState {
	config: TrackerConfig;
	frames: Frame[];
	timer: NodeJS.Timeout | undefined;
	running: boolean;
	pausedReason: string | undefined;
	lastCaptureAt: number | undefined;
	captureBusy: boolean;
	appendEntry?: (customType: string, data?: unknown) => void;
}

const state: TrackerState = {
	config: {
		enabled: false,
		interval_ms: DEFAULT_INTERVAL_MS,
		max_frames: DEFAULT_MAX_FRAMES,
		sensitive_apps: DEFAULT_SENSITIVE_APPS,
		history_dir: DEFAULT_HISTORY_DIR,
	},
	frames: [],
	timer: undefined,
	running: false,
	pausedReason: undefined,
	lastCaptureAt: undefined,
	captureBusy: false,
};

function compactText(text: string, maxChars = 1200) {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 80)).trimEnd()}\n[truncated ${text.length - maxChars} chars]`;
}

function result(text: string, details: Record<string, unknown> = {}, maxChars = 1200) {
	return { content: [{ type: "text" as const, text: compactText(text, maxChars) }], details };
}

async function run(command: string, args: string[] = [], timeoutMs = 10000) {
	const { stdout, stderr } = await execFileAsync(command, args, {
		timeout: timeoutMs,
		maxBuffer: 1024 * 1024,
	});
	return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}

async function osascript(lines: string[], args: string[] = []) {
	return run("osascript", lines.flatMap((line) => ["-e", line]).concat(["--", ...args]));
}

function logEvent(event: string, data: Record<string, unknown> = {}) {
	if (!state.appendEntry) return;
	try {
		state.appendEntry("screen-tracker-event", { event, at: Date.now(), ...data });
	} catch {
		// session may already be shutting down; best-effort
	}
}

async function loadConfig(): Promise<TrackerConfig> {
	const cfg: TrackerConfig = {
		enabled: false,
		interval_ms: DEFAULT_INTERVAL_MS,
		max_frames: DEFAULT_MAX_FRAMES,
		sensitive_apps: [...DEFAULT_SENSITIVE_APPS],
		history_dir: DEFAULT_HISTORY_DIR,
	};
	try {
		const raw = await readFile(DEFAULT_CONFIG_PATH, "utf8");
		const parsed = JSON.parse(raw);
		if (typeof parsed?.enabled === "boolean") cfg.enabled = parsed.enabled;
		if (typeof parsed?.interval_ms === "number" && parsed.interval_ms >= 500) {
			cfg.interval_ms = Math.floor(parsed.interval_ms);
		}
		if (typeof parsed?.max_frames === "number" && parsed.max_frames >= 1) {
			cfg.max_frames = Math.floor(parsed.max_frames);
		}
		if (Array.isArray(parsed?.sensitive_apps)) {
			cfg.sensitive_apps = parsed.sensitive_apps.filter((entry: unknown): entry is string => typeof entry === "string");
		}
		if (typeof parsed?.history_dir === "string" && parsed.history_dir.length > 0) {
			cfg.history_dir = parsed.history_dir;
		}
	} catch {
		// missing or unreadable config; defaults stand
	}
	return cfg;
}

async function persistEnabledFlag(enabled: boolean) {
	try {
		const merged = { ...state.config, enabled };
		await writeFile(DEFAULT_CONFIG_PATH, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
	} catch {
		// best-effort; do not crash tracker if config write fails
	}
}

async function ensureHistoryDir(dir: string) {
	await mkdir(dir, { recursive: true });
}

async function getFrontmostApp(): Promise<string> {
	try {
		const text = await osascript([
			'tell application "System Events" to get name of first application process whose frontmost is true',
		]);
		return text.trim() || "unknown";
	} catch {
		return "unknown";
	}
}

function appIsSensitive(app: string, sensitive: string[]) {
	const lowered = app.toLowerCase();
	return sensitive.some((entry) => lowered.includes(entry.toLowerCase()));
}

async function fingerprintImage(pngPath: string): Promise<string> {
	// Downsample to a small grayscale BMP via sips, then SHA256 the raw bytes.
	// BMP is wide-availability and sips can write it; we hash the entire file body.
	const tmpDir = await mkdtemp(join(tmpdir(), "pi-screen-fp-"));
	const downPath = join(tmpDir, "down.bmp");
	try {
		await run("sips", [
			"-s",
			"format",
			"bmp",
			"-Z",
			String(FINGERPRINT_DOWNSAMPLE),
			"-s",
			"formatOptions",
			"low",
			pngPath,
			"--out",
			downPath,
		], 8000);
		const buf = await readFile(downPath);
		// Skip the BMP header (14 + 40 = 54 bytes) so identical-image-different-metadata still hashes equal.
		const body = buf.length > 54 ? buf.subarray(54) : buf;
		return createHash("sha256").update(body).digest("hex").slice(0, 32);
	} catch {
		// Fallback: hash the full PNG if sips downsample fails.
		try {
			const buf = await readFile(pngPath);
			return createHash("sha256").update(buf).digest("hex").slice(0, 32);
		} catch {
			return "";
		}
	} finally {
		try {
			await rm(tmpDir, { recursive: true, force: true });
		} catch {
			// best-effort
		}
	}
}

async function pruneFrames() {
	while (state.frames.length > state.config.max_frames) {
		const old = state.frames.shift();
		if (old) {
			try {
				await rm(old.path, { force: true });
			} catch {
				// best-effort
			}
		}
	}
}

async function pruneOrphans() {
	// Remove any files in the history dir that aren't currently tracked in the ring buffer.
	try {
		const tracked = new Set(state.frames.map((f) => f.path));
		const entries = await readdir(state.config.history_dir);
		await Promise.all(
			entries
				.filter((name) => name.endsWith(".png"))
				.map(async (name) => {
					const path = join(state.config.history_dir, name);
					if (tracked.has(path)) return;
					try {
						await rm(path, { force: true });
					} catch {
						// best-effort
					}
				}),
		);
	} catch {
		// dir missing or unreadable; nothing to do
	}
}

async function tick() {
	if (state.captureBusy) return; // skip overlap if previous capture still running
	state.captureBusy = true;
	try {
		const frontmostApp = await getFrontmostApp();
		if (appIsSensitive(frontmostApp, state.config.sensitive_apps)) {
			if (state.pausedReason !== `sensitive:${frontmostApp}`) {
				state.pausedReason = `sensitive:${frontmostApp}`;
				logEvent("pause", { frontmostApp });
			}
			return;
		}
		if (state.pausedReason) {
			logEvent("resume", { frontmostApp });
			state.pausedReason = undefined;
		}
		await ensureHistoryDir(state.config.history_dir);
		const path = join(state.config.history_dir, `frame-${Date.now()}.png`);
		await run("screencapture", ["-x", path], 8000);
		const fingerprint = await fingerprintImage(path);
		const frame: Frame = { path, timestamp: Date.now(), fingerprint, frontmostApp };
		state.frames.push(frame);
		state.lastCaptureAt = frame.timestamp;
		await pruneFrames();
	} catch (error) {
		// Don't kill the loop on a single capture error
		logEvent("capture_error", { message: error instanceof Error ? error.message : String(error) });
	} finally {
		state.captureBusy = false;
	}
}

async function startLoop() {
	if (state.running) return;
	await ensureHistoryDir(state.config.history_dir);
	state.running = true;
	state.pausedReason = undefined;
	// Schedule recurring captures using setInterval; first capture fires soon (not blocking startup).
	state.timer = setInterval(() => {
		void tick();
	}, state.config.interval_ms);
	// Don't keep the event loop alive on shutdown solely because of this timer.
	if (typeof state.timer.unref === "function") state.timer.unref();
	logEvent("start", { interval_ms: state.config.interval_ms, max_frames: state.config.max_frames });
	// Kick off an immediate first capture (no need to wait a full interval).
	void tick();
}

async function stopLoop(clearFrames: boolean) {
	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	state.running = false;
	state.pausedReason = undefined;
	logEvent("stop", { frame_count: state.frames.length });
	if (clearFrames) {
		const paths = state.frames.map((f) => f.path);
		state.frames = [];
		await Promise.all(
			paths.map((path) =>
				rm(path, { force: true }).catch(() => {
					/* best-effort */
				}),
			),
		);
		await pruneOrphans();
	}
}

function statusSnapshot() {
	const lastCaptureMsAgo = state.lastCaptureAt ? Date.now() - state.lastCaptureAt : null;
	return {
		enabled: state.running,
		frame_count: state.frames.length,
		frontmost_app: state.frames.at(-1)?.frontmostApp ?? null,
		last_capture_ms_ago: lastCaptureMsAgo,
		paused_reason: state.pausedReason ?? null,
		interval_ms: state.config.interval_ms,
		max_frames: state.config.max_frames,
		history_dir: state.config.history_dir,
		sensitive_apps: state.config.sensitive_apps,
	};
}

function frameMetadata(frame: Frame) {
	return {
		path: frame.path,
		file: basename(frame.path),
		timestamp: frame.timestamp,
		iso: new Date(frame.timestamp).toISOString(),
		fingerprint: frame.fingerprint,
		frontmostApp: frame.frontmostApp,
	};
}

function findFrameNearestTimestamp(target: number) {
	if (state.frames.length === 0) return undefined;
	let best = state.frames[0];
	let bestDelta = Math.abs(best.timestamp - target);
	for (const frame of state.frames) {
		const delta = Math.abs(frame.timestamp - target);
		if (delta < bestDelta) {
			best = frame;
			bestDelta = delta;
		}
	}
	return best;
}

function normalizeTimestampInput(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value <= 0) return undefined;
	// Accept seconds (10-digit) or milliseconds (13-digit).
	return value < 1e12 ? value * 1000 : value;
}

async function callQwenVlmTwoImages(prompt: string, image1: string, image2: string, maxTokens = 240) {
	const payload = {
		model: qwenVlmModel,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: prompt },
					{ type: "image_url", image_url: { url: image1 } },
					{ type: "image_url", image_url: { url: image2 } },
				],
			},
		],
		max_tokens: Math.max(32, Math.min(maxTokens, 600)),
		stream: false,
		temperature: 0,
	};
	const response = await fetch(`${qwenVlmBaseUrl}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(180000),
	});
	const body = (await response.text()).trim();
	if (!response.ok) {
		throw new Error(`Qwen VLM HTTP ${response.status}: ${body.slice(0, 800)}`);
	}
	const parsed = JSON.parse(body);
	return String(parsed.choices?.[0]?.message?.content ?? body).trim();
}

const macosScreenHistory = defineTool({
	name: "macos_screen_history",
	label: "Screen History",
	description: "Return captured screen frames within a recent time window with metadata only (no contents).",
	promptSnippet: "Inspect the recent screen-tracker frames captured in the background.",
	parameters: Type.Object({
		seconds_back: Type.Number({ description: "How many seconds back to include frames for." }),
	}),
	async execute(_id, params) {
		const cutoff = Date.now() - Math.max(0, params.seconds_back) * 1000;
		const frames = state.frames.filter((f) => f.timestamp >= cutoff).map(frameMetadata);
		const summary = state.running
			? `${frames.length} frames in last ${params.seconds_back}s (tracker on)`
			: `${frames.length} frames available (tracker off)`;
		const body = frames
			.map((f) => `${f.iso} ${f.frontmostApp} fp=${f.fingerprint} ${f.file}`)
			.join("\n");
		return result(`${summary}\n${body}`.trim(), { frames, status: statusSnapshot() });
	},
});

const macosWaitForScreenChange = defineTool({
	name: "macos_wait_for_screen_change",
	label: "Wait For Screen Change",
	description: "Wait until the screen fingerprint differs from the current latest frame, or timeout.",
	promptSnippet: "Pause until the screen visibly changes, or the timeout elapses.",
	parameters: Type.Object({
		timeout_seconds: Type.Number({ description: "Maximum seconds to wait." }),
		hash_threshold: Type.Optional(
			Type.Number({ description: "Reserved; current fingerprint is exact-match only.", default: 0 }),
		),
	}),
	async execute(_id, params) {
		if (!state.running) {
			return result("Screen tracker is not enabled; nothing to watch. Toggle it on first.", {
				changed: false,
				reason: "tracker_disabled",
				status: statusSnapshot(),
			});
		}
		const baseline = state.frames.at(-1)?.fingerprint;
		const deadline = Date.now() + Math.max(0, params.timeout_seconds) * 1000;
		const pollIntervalMs = Math.min(750, Math.max(150, Math.floor(state.config.interval_ms / 4)));
		while (Date.now() < deadline) {
			const latest = state.frames.at(-1);
			if (latest && latest.fingerprint && latest.fingerprint !== baseline) {
				return result(
					`Screen changed at ${new Date(latest.timestamp).toISOString()} (app: ${latest.frontmostApp})`,
					{ changed: true, frame: frameMetadata(latest), baseline, status: statusSnapshot() },
				);
			}
			await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
		}
		return result(`No screen change within ${params.timeout_seconds}s.`, {
			changed: false,
			baseline,
			status: statusSnapshot(),
		});
	},
});

const macosScreenDiff = defineTool({
	name: "macos_screen_diff",
	label: "Screen Diff",
	description: "Describe the visual difference between two captured frames using the local Qwen VLM.",
	promptSnippet: "Ask the VLM to describe how the screen changed between two captured frames.",
	parameters: Type.Object({
		t1: Type.Optional(Type.Number({ description: "Unix timestamp (s or ms) for the earlier frame. Omit to use second-to-last." })),
		t2: Type.Optional(Type.Number({ description: "Unix timestamp (s or ms) for the later frame. Omit to use latest." })),
	}),
	async execute(_id, params) {
		if (state.frames.length < 2) {
			return result(`Need at least 2 frames to diff; have ${state.frames.length}.`, {
				diffed: false,
				status: statusSnapshot(),
			});
		}
		const t1 = normalizeTimestampInput(params.t1);
		const t2 = normalizeTimestampInput(params.t2);
		const frameA =
			t1 !== undefined ? findFrameNearestTimestamp(t1) : state.frames[state.frames.length - 2];
		const frameB = t2 !== undefined ? findFrameNearestTimestamp(t2) : state.frames[state.frames.length - 1];
		if (!frameA || !frameB) {
			return result("Could not resolve frames for diff.", { diffed: false, status: statusSnapshot() });
		}
		// Verify on-disk presence; ring-buffer eviction could have removed them.
		try {
			await Promise.all([stat(frameA.path), stat(frameB.path)]);
		} catch {
			return result("Frame file missing on disk (likely evicted). Try a shorter window.", {
				diffed: false,
				frameA: frameMetadata(frameA),
				frameB: frameMetadata(frameB),
			});
		}
		if (frameA.fingerprint && frameA.fingerprint === frameB.fingerprint) {
			return result(
				`Frames have identical fingerprint (${frameA.fingerprint}); no visible change.`,
				{ diffed: true, identical: true, frameA: frameMetadata(frameA), frameB: frameMetadata(frameB) },
			);
		}
		const prompt = [
			"You are comparing two consecutive macOS screenshots from a continuous screen tracker.",
			`Image 1 timestamp: ${new Date(frameA.timestamp).toISOString()} (frontmost: ${frameA.frontmostApp}).`,
			`Image 2 timestamp: ${new Date(frameB.timestamp).toISOString()} (frontmost: ${frameB.frontmostApp}).`,
			"Describe what changed between Image 1 and Image 2 in 4-6 compact bullet lines.",
			"Mention only user-visible differences: app switches, window changes, new content, opened menus, typed text.",
			"Do not restate what is unchanged. No markdown headings.",
		].join("\n");
		let text: string;
		try {
			text = await callQwenVlmTwoImages(prompt, frameA.path, frameB.path, 240);
		} catch (error) {
			return result(
				`VLM diff failed: ${error instanceof Error ? error.message : String(error)}`,
				{ diffed: false, frameA: frameMetadata(frameA), frameB: frameMetadata(frameB) },
			);
		}
		return result(
			[
				`frame1: ${basename(frameA.path)} fp=${frameA.fingerprint} app=${frameA.frontmostApp}`,
				`frame2: ${basename(frameB.path)} fp=${frameB.fingerprint} app=${frameB.frontmostApp}`,
				"",
				text,
			].join("\n"),
			{ diffed: true, frameA: frameMetadata(frameA), frameB: frameMetadata(frameB), description: text },
			1400,
		);
	},
});

const macosScreenTrackerStatus = defineTool({
	name: "macos_screen_tracker_status",
	label: "Screen Tracker Status",
	description: "Report whether continuous screen tracking is on, plus frame count and pause reason.",
	promptSnippet: "Check the continuous screen-tracker state.",
	parameters: Type.Object({}),
	async execute() {
		const snap = statusSnapshot();
		const text = [
			`enabled: ${snap.enabled}`,
			`frame_count: ${snap.frame_count}`,
			`frontmost_app: ${snap.frontmost_app ?? "(none)"}`,
			`last_capture_ms_ago: ${snap.last_capture_ms_ago ?? "n/a"}`,
			`paused_reason: ${snap.paused_reason ?? "(not paused)"}`,
			`interval_ms: ${snap.interval_ms}`,
			`max_frames: ${snap.max_frames}`,
			`history_dir: ${snap.history_dir}`,
		].join("\n");
		return result(text, snap);
	},
});

const macosScreenTrackerToggle = defineTool({
	name: "macos_screen_tracker_toggle",
	label: "Screen Tracker Toggle",
	description: "Turn the continuous screen tracker on or off; persists the choice to screen-tracker.json.",
	promptSnippet: "Start or stop the background screen tracker.",
	parameters: Type.Object({
		enabled: Type.Boolean({ description: "true to start tracking, false to stop." }),
	}),
	async execute(_id, params) {
		if (params.enabled) {
			await startLoop();
		} else {
			await stopLoop(true);
		}
		state.config.enabled = params.enabled;
		await persistEnabledFlag(params.enabled);
		const snap = statusSnapshot();
		return result(`Screen tracker ${params.enabled ? "started" : "stopped"}.`, snap);
	},
});

export default function screenTrackerExtension(pi: ExtensionAPI) {
	state.appendEntry = (customType, data) => pi.appendEntry(customType, data);

	for (const tool of [
		macosScreenHistory,
		macosWaitForScreenChange,
		macosScreenDiff,
		macosScreenTrackerStatus,
		macosScreenTrackerToggle,
	]) {
		pi.registerTool(tool);
	}

	pi.on("session_start", async (_event, ctx) => {
		state.config = await loadConfig();
		if (state.config.enabled) {
			await startLoop();
			ctx.ui.setStatus("screen-tracker", `screen-tracker on (${state.config.interval_ms}ms)`);
		} else {
			ctx.ui.setStatus("screen-tracker", "screen-tracker off");
		}
	});

	pi.on("session_shutdown", async () => {
		await stopLoop(true);
	});
}

export const __test = {
	state,
	loadConfig,
	fingerprintImage,
	appIsSensitive,
	findFrameNearestTimestamp,
	normalizeTimestampInput,
	statusSnapshot,
	tools: {
		macosScreenHistory,
		macosWaitForScreenChange,
		macosScreenDiff,
		macosScreenTrackerStatus,
		macosScreenTrackerToggle,
	},
};
