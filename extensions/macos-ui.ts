import { execFile } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

async function run(command: string, args: string[] = [], timeoutMs = 15000) {
	const { stdout, stderr } = await execFileAsync(command, args, {
		timeout: timeoutMs,
		maxBuffer: 4 * 1024 * 1024,
	});
	return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}

async function runRaw(command: string, args: string[] = [], timeoutMs = 15000) {
	// Returns stdout without trimming/merging stderr (used when JSON must round-trip).
	const { stdout } = await execFileAsync(command, args, {
		timeout: timeoutMs,
		maxBuffer: 8 * 1024 * 1024,
	});
	return stdout;
}

async function osascript(lines: string[], args: string[] = []) {
	return run("osascript", lines.flatMap((line) => ["-e", line]).concat(["--", ...args]));
}

async function commandExists(cmd: string): Promise<boolean> {
	try {
		await execFileAsync("/usr/bin/which", [cmd], { timeout: 2000 });
		return true;
	} catch {
		return false;
	}
}

export function compactText(text: string, maxChars = 1200) {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 80)).trimEnd()}\n[truncated ${text.length - maxChars} chars]`;
}

function result(text: string, details: Record<string, unknown> = {}, maxChars = 1200) {
	return { content: [{ type: "text" as const, text: compactText(text, maxChars) }], details };
}

const qwenVlmBaseUrl = process.env.PI_QWEN_VLM_BASE_URL ?? "http://127.0.0.1:8080/v1";
const qwenVlmModel =
	process.env.PI_QWEN_VLM_MODEL ?? `${process.env.HOME}/.cache/huggingface/hub/Qwen3.6-35B-A3B-4bit`;

// Qwen 3.6 always-thinks quirk: needs generous max_tokens even with enable_thinking:false.
const QWEN_MAX_TOKENS_CAP = 4096;
const QWEN_MAX_TOKENS_FLOOR = 256;

let latestScreenshotPath: string | undefined;

interface ShotInfo {
	path: string;
	width: number;
	height: number;
	bytes: number;
	scale: number;
	originX: number;
	originY: number;
	scope: "screen" | "frontWindow" | "windowId";
}

async function ensureScreenshotDir() {
	const dir = join(tmpdir(), "pi-macos-ui");
	await mkdir(dir, { recursive: true });
	return dir;
}

async function screenshotPath(prefix = "screen") {
	const dir = await ensureScreenshotDir();
	return join(dir, `${prefix}-${Date.now()}.png`);
}

async function imageInfo(path: string) {
	const fileInfo = await stat(path);
	const sipsOutput = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path]).catch(() => "");
	const width = Number(sipsOutput.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
	const height = Number(sipsOutput.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
	return { width, height, bytes: fileInfo.size };
}

async function captureScreenshot(path?: string) {
	const outputPath = path || (await screenshotPath());
	await run("screencapture", ["-x", outputPath]);
	latestScreenshotPath = outputPath;
	const info = await imageInfo(outputPath);
	return { path: outputPath, ...info };
}

async function desktopBounds() {
	const text = await osascript(['tell application "Finder" to get bounds of window of desktop']);
	const [left, top, right, bottom] = text
		.split(",")
		.map((part) => Number(part.trim()))
		.filter((value) => Number.isFinite(value));
	return { left, top, width: right - left, height: bottom - top };
}

async function screenScaleFor(width: number) {
	const bounds = await desktopBounds();
	return bounds.width > 0 ? width / bounds.width : 1;
}

async function frontWindowBounds(app?: string) {
	const text = await osascript(
		[
			"on run argv",
			"set appName to item 1 of argv",
			'tell application "System Events"',
			'if appName is "" then',
			"set p to first application process whose frontmost is true",
			"else",
			"set p to first application process whose name contains appName",
			"set frontmost of p to true",
			"delay 0.2",
			"end if",
			"tell window 1 of p",
			"set {x, y} to position",
			"set {w, h} to size",
			"end tell",
			'return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text) & "," & name of p',
			"end tell",
			"end run",
		],
		[app ?? ""],
	);
	const parts = text.split(",");
	const [x, y, w, h] = parts.slice(0, 4).map((part) => Number(part.trim()));
	return { x, y, width: w, height: h, app: parts.slice(4).join(",").trim() };
}

async function captureWindowScreenshot(path?: string, app?: string): Promise<ShotInfo> {
	const bounds = await frontWindowBounds(app);
	const outputPath = path || (await screenshotPath("window"));
	await run("screencapture", [
		"-x",
		"-R",
		`${Math.round(bounds.x)},${Math.round(bounds.y)},${Math.round(bounds.width)},${Math.round(bounds.height)}`,
		outputPath,
	]);
	latestScreenshotPath = outputPath;
	const info = await imageInfo(outputPath);
	const scale = bounds.width > 0 ? info.width / bounds.width : 1;
	return {
		path: outputPath,
		...info,
		scale,
		originX: bounds.x,
		originY: bounds.y,
		scope: "frontWindow",
	};
}

async function captureScopedScreenshot(
	scope: "screen" | "frontWindow" = "screen",
	path?: string,
	app?: string,
): Promise<ShotInfo> {
	if (scope === "frontWindow") {
		return captureWindowScreenshot(path, app);
	}
	const shot = await captureScreenshot(path);
	const scale = await screenScaleFor(shot.width);
	return { ...shot, scale, originX: 0, originY: 0, scope: "screen" };
}

export function extractFirstJson(text: string) {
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

async function callQwenVlm(prompt: string, imagePath: string, maxTokens = 1024) {
	// DO NOT add file:// prefix — MLX server fails with "Failed to load image from file://...".
	const payload = {
		model: qwenVlmModel,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: prompt },
					{ type: "image_url", image_url: { url: imagePath } },
				],
			},
		],
		// 4-bit MoE deadlocks at temperature 0; nudge sampling + frequency_penalty to break repetition loops.
		max_tokens: Math.max(QWEN_MAX_TOKENS_FLOOR, Math.min(maxTokens, QWEN_MAX_TOKENS_CAP)),
		stream: false,
		temperature: 0.2,
		frequency_penalty: 0.5,
	};
	const response = await fetch(`${qwenVlmBaseUrl}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(45000),
	});
	const body = (await response.text()).trim();
	if (!response.ok) {
		throw new Error(`Qwen VLM HTTP ${response.status}: ${body.slice(0, 1000)}`);
	}
	const parsed = JSON.parse(body);
	return String(parsed.choices?.[0]?.message?.content ?? body).trim();
}

export function screenPointFromImageCoordinate(shot: ShotInfo, x: number, y: number) {
	const imageX = x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? (x / 1000) * shot.width : x;
	const imageY = x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? (y / 1000) * shot.height : y;
	return {
		x: shot.originX + imageX / (shot.scale || 1),
		y: shot.originY + imageY / (shot.scale || 1),
		imageX,
		imageY,
	};
}

export async function locateTarget(
	target: string,
	imagePath?: string,
	scope: "screen" | "frontWindow" = "frontWindow",
	app?: string,
) {
	const shot = imagePath
		? ({
				path: imagePath,
				...(await imageInfo(imagePath)),
				scale: 1,
				originX: 0,
				originY: 0,
				scope: "screen",
			} as ShotInfo)
		: await captureScopedScreenshot(scope, undefined, app);
	const prompt = [
		"You are controlling a macOS desktop by screenshot coordinates.",
		`Screenshot size is ${shot.width}x${shot.height} pixels.`,
		`This screenshot is a ${shot.scope}.`,
		`Find the UI target: ${target}`,
		"Return x and y as normalized visual coordinates from 0 to 1000, where top-left is 0,0 and bottom-right is 1000,1000.",
		"Return ONLY strict JSON with this schema:",
		'{"found":true,"x":123,"y":456,"confidence":0.0,"reason":"short reason"}',
		"If the target is not visible, return:",
		'{"found":false,"x":null,"y":null,"confidence":0.0,"reason":"short reason"}',
		"Pick the center of the clickable target. Do not return pixel coordinates.",
	].join("\n");
	const raw = await callQwenVlm(prompt, shot.path, 1024);
	const parsed = extractFirstJson(raw);
	return { shot, raw, parsed };
}

function modifierList(modifiers: string[] | undefined) {
	const allowed = new Map([
		["command", "command down"],
		["cmd", "command down"],
		["shift", "shift down"],
		["option", "option down"],
		["alt", "option down"],
		["control", "control down"],
		["ctrl", "control down"],
	]);
	const mapped = (modifiers ?? [])
		.map((modifier) => allowed.get(modifier.toLowerCase()))
		.filter((modifier): modifier is string => Boolean(modifier));
	return `{${mapped.join(", ")}}`;
}

const keyCodes: Record<string, number> = {
	return: 36,
	enter: 36,
	tab: 48,
	space: 49,
	delete: 51,
	backspace: 51,
	escape: 53,
	esc: 53,
	left: 123,
	right: 124,
	down: 125,
	up: 126,
	f1: 122,
	f2: 120,
	f3: 99,
	f4: 118,
	f5: 96,
	f6: 97,
	f7: 98,
	f8: 100,
	f9: 101,
	f10: 109,
	f11: 103,
	f12: 111,
	home: 115,
	end: 119,
	pageup: 116,
	pagedown: 121,
};

async function clickAt(x: number, y: number) {
	// cliclick is the user's preferred path (more reliable than AppleScript click for Tauri apps);
	// AppleScript fallback kept for environments without cliclick.
	try {
		await run("cliclick", [`c:${Math.round(x)},${Math.round(y)}`]);
		return "cliclick";
	} catch {
		await osascript([`tell application "System Events" to click at {${Math.round(x)}, ${Math.round(y)}}`]);
		return "applescript";
	}
}

const commonGuidelines = [
	"Use macos_apps, macos_describe_frontmost, macos_window_list, or macos_screenshot before clicking when the target UI is unclear.",
	"Prefer macos_click_button for named buttons over coordinate clicks.",
	"If accessibility labels are missing, use qwen_vlm_locate_target or macos_vlm_click_target.",
	"For describing what is on the desktop overall, default scope is 'screen' — use 'frontWindow' only for active-window questions.",
	"Do not click destructive or externally visible actions unless the user explicitly asked for that action.",
];

const macosApps = defineTool({
	name: "macos_apps",
	label: "macOS Apps",
	description: "List visible macOS application processes and the current frontmost app.",
	promptSnippet: "List visible macOS apps and identify the frontmost app.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({}),
	async execute() {
		const text = await osascript([
			'tell application "System Events"',
			"set frontApp to name of first application process whose frontmost is true",
			"set appNames to name of every application process whose background only is false",
			'return "frontmost: " & frontApp & linefeed & "visible apps:" & linefeed & appNames',
			"end tell",
		]);
		return result(text);
	},
});

const macosActivate = defineTool({
	name: "macos_activate",
	label: "Activate App",
	description: "Bring a macOS application to the front by app or process name.",
	promptSnippet: "Activate a named macOS app before typing or clicking in it.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		app: Type.String({ description: "Application/process name, for example Pre-Redact, Safari, Terminal." }),
	}),
	async execute(_id, params) {
		await run("open", ["-a", params.app]).catch(async () => {
			await osascript(
				[
					"on run argv",
					'tell application "System Events" to set frontmost of first application process whose name is item 1 of argv to true',
					"end run",
				],
				[params.app],
			);
		});
		await osascript(
			[
				"on run argv",
				'tell application "System Events"',
				"try",
				"set frontmost of first application process whose name contains item 1 of argv to true",
				"end try",
				"end tell",
				"end run",
			],
			[params.app],
		);
		return result(`Activated ${params.app}`, { app: params.app });
	},
});

const macosAppLaunchWithArgs = defineTool({
	name: "macos_app_launch_with_args",
	label: "Launch App with Args",
	description: "Launch a macOS app with command-line arguments via `open -a App --args ...`.",
	promptSnippet: "Launch a macOS app with command-line arguments.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		app: Type.String({ description: "Application name or .app bundle path." }),
		args: Type.Optional(Type.Array(Type.String(), { description: "Arguments to pass after --args." })),
		newInstance: Type.Optional(Type.Boolean({ description: "Open a new instance (-n).", default: false })),
	}),
	async execute(_id, params) {
		const flags = ["-a", params.app];
		if (params.newInstance) flags.unshift("-n");
		const argv = params.args && params.args.length ? [...flags, "--args", ...params.args] : flags;
		await run("open", argv);
		return result(`Launched ${params.app}`, { app: params.app, args: params.args ?? [], newInstance: !!params.newInstance });
	},
});

const macosFinderReveal = defineTool({
	name: "macos_finder_reveal",
	label: "Reveal in Finder",
	description: "Reveal a file or folder in Finder using `open -R`.",
	promptSnippet: "Reveal a path in Finder.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		path: Type.String({ description: "Absolute path to reveal." }),
	}),
	async execute(_id, params) {
		await run("open", ["-R", params.path]);
		return result(`Revealed ${params.path} in Finder`, { path: params.path });
	},
});

const macosScreenshot = defineTool({
	name: "macos_screenshot",
	label: "Screenshot",
	description: "Capture a full-screen macOS screenshot to a temporary PNG file for VLM analysis.",
	promptSnippet: "Capture the current screen as an image file for visual inspection.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		path: Type.Optional(Type.String({ description: "Optional output PNG path. Defaults to /tmp/pi-macos-ui/..." })),
		scope: Type.Optional(Type.String({ description: "screen or frontWindow. Defaults to screen." })),
		app: Type.Optional(Type.String({ description: "Optional app/process name for frontWindow capture." })),
	}),
	async execute(_id, params) {
		const scope = params.scope === "frontWindow" ? "frontWindow" : "screen";
		const shot = await captureScopedScreenshot(scope, params.path, params.app);
		return result(
			[
				`Screenshot saved: ${shot.path}`,
				`file: ${basename(shot.path)}`,
				`scope: ${shot.scope}`,
				`size: ${shot.width}x${shot.height} pixels`,
				`scale: ${shot.scale}`,
				`screen origin: ${shot.originX},${shot.originY} points`,
				`bytes: ${shot.bytes}`,
			].join("\n"),
			shot as unknown as Record<string, unknown>,
		);
	},
});

const macosScreenshotWindowId = defineTool({
	name: "macos_screenshot_window_id",
	label: "Screenshot Window by ID",
	description: "Capture a single macOS window by its peekaboo window-id to a temporary PNG.",
	promptSnippet: "Capture a specific window by id (use macos_window_list to discover ids).",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		windowId: Type.Number({ description: "Window id from macos_window_list." }),
		path: Type.Optional(Type.String({ description: "Optional output PNG path." })),
	}),
	async execute(_id, params) {
		const outputPath = params.path || (await screenshotPath(`window-${params.windowId}`));
		await run("peekaboo", ["image", "--window-id", String(params.windowId), "--path", outputPath], 20000);
		latestScreenshotPath = outputPath;
		const info = await imageInfo(outputPath);
		const shot: ShotInfo = {
			path: outputPath,
			...info,
			scale: 1,
			originX: 0,
			originY: 0,
			scope: "windowId",
		};
		return result(
			[
				`Screenshot saved: ${shot.path}`,
				`window-id: ${params.windowId}`,
				`size: ${shot.width}x${shot.height} pixels`,
				`bytes: ${shot.bytes}`,
			].join("\n"),
			shot as unknown as Record<string, unknown>,
		);
	},
});

const macosWindowList = defineTool({
	name: "macos_window_list",
	label: "List Windows",
	description: "List visible macOS windows with id, app, title, and bounds via peekaboo.",
	promptSnippet: "List visible windows (id, app, title, bounds) so downstream tools can refer to a window-id.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		app: Type.Optional(Type.String({ description: "Optional app name to filter results." })),
	}),
	async execute(_id, params) {
		const args = ["list", "windows", "--json-output"];
		if (params.app) args.push("--app", params.app);
		let raw: string;
		try {
			raw = await runRaw("peekaboo", args, 10000);
		} catch (error) {
			return result(`peekaboo windows failed: ${(error as Error).message}`, { error: (error as Error).message });
		}
		let parsed: unknown = raw;
		try {
			parsed = JSON.parse(raw);
		} catch {
			/* leave raw */
		}
		const summary = summarizeWindowList(parsed);
		return result(summary || raw.trim() || "No windows found.", { windows: parsed }, 2000);
	},
});

function summarizeWindowList(parsed: unknown): string {
	if (!parsed || typeof parsed !== "object") return "";
	const root = parsed as Record<string, unknown>;
	const data = (root.data ?? root) as Record<string, unknown>;
	const windows = (data.windows ?? data) as unknown;
	if (!Array.isArray(windows)) return "";
	const lines = windows.map((entry) => {
		const w = entry as Record<string, unknown>;
		const id = w.window_id ?? w.windowId ?? w.id ?? "?";
		const app = w.app_name ?? w.app ?? w.application ?? "?";
		const title = w.window_title ?? w.title ?? w.name ?? "";
		const bounds = w.bounds ?? w.frame ?? "";
		return `id=${id} app=${app} title=${JSON.stringify(title)} bounds=${JSON.stringify(bounds)}`;
	});
	return lines.join("\n");
}

const qwenVlmDescribeScreen = defineTool({
	name: "qwen_vlm_describe_screen",
	label: "VLM Describe Screen",
	description: "Ask the local Qwen VLM server to describe a screenshot or the current screen.",
	promptSnippet: "Use local Qwen VLM to visually describe the current screen or a screenshot.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		prompt: Type.Optional(Type.String({ description: "Question to ask about the screenshot." })),
		imagePath: Type.Optional(Type.String({ description: "Existing screenshot path. If omitted, captures a new screenshot." })),
		scope: Type.Optional(Type.String({ description: "screen or frontWindow. Defaults to screen (full desktop)." })),
		app: Type.Optional(Type.String({ description: "Optional app/process name for frontWindow capture." })),
		maxTokens: Type.Optional(Type.Number({ description: "Maximum VLM output tokens.", default: 1024 })),
	}),
	async execute(_id, params) {
		// Bug fix: default to 'screen', otherwise we describe the terminal pi runs in.
		const scope: "screen" | "frontWindow" = params.scope === "frontWindow" ? "frontWindow" : "screen";
		const shot = params.imagePath
			? ({
					path: params.imagePath,
					...(await imageInfo(params.imagePath)),
					scale: 1,
					originX: 0,
					originY: 0,
					scope: "screen" as const,
				} as ShotInfo)
			: await captureScopedScreenshot(scope, undefined, params.app);
		if (!params.imagePath) {
			latestScreenshotPath = shot.path;
		}
		const prompt =
			params.prompt ??
			[
				"Describe this macOS screenshot for a desktop automation agent.",
				"Return at most 8 compact bullet lines.",
				"Mention only visible app/window, active tab/page, and clickable targets.",
				"Do not include markdown headings or long explanations.",
			].join(" ");
		const text = await callQwenVlm(prompt, shot.path, params.maxTokens ?? 1024);
		return result(
			`screenshot: ${shot.path}\nfile: ${basename(shot.path)}\nscope: ${shot.scope}\nsize: ${shot.width}x${shot.height}\n\n${text}`,
			{ screenshot: shot },
			2000,
		);
	},
});

const qwenVlmDescribeLatest = defineTool({
	name: "qwen_vlm_describe_latest",
	label: "VLM Describe Latest Screenshot",
	description: "Ask the local Qwen VLM to describe the most recently captured screenshot. Falls back to a fresh screen capture if none exists.",
	promptSnippet: "Re-use the last screenshot for another VLM question without re-capturing.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		prompt: Type.Optional(Type.String({ description: "Question to ask about the latest screenshot." })),
		maxTokens: Type.Optional(Type.Number({ description: "Maximum VLM output tokens.", default: 1024 })),
	}),
	async execute(_id, params) {
		const path = latestScreenshotPath ?? (await captureScreenshot()).path;
		latestScreenshotPath = path;
		const info = await imageInfo(path);
		const prompt =
			params.prompt ??
			"Describe this screenshot for a desktop automation agent. Return at most 8 compact bullet lines.";
		const text = await callQwenVlm(prompt, path, params.maxTokens ?? 1024);
		return result(
			`screenshot: ${path}\nfile: ${basename(path)}\nsize: ${info.width}x${info.height}\n\n${text}`,
			{ screenshot: { path, ...info } },
			2000,
		);
	},
});

const qwenVlmLocateTarget = defineTool({
	name: "qwen_vlm_locate_target",
	label: "VLM Locate Target",
	description: "Use local Qwen VLM to locate a visible UI target and return absolute screen coordinates.",
	promptSnippet: "Ask Qwen VLM where a visible UI target is on the screenshot and get x/y coordinates.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		target: Type.String({ description: "Visible target to locate, for example 'Redact Now button'." }),
		imagePath: Type.Optional(Type.String({ description: "Existing screenshot path. If omitted, captures a new screenshot." })),
		scope: Type.Optional(Type.String({ description: "screen or frontWindow. Defaults to frontWindow." })),
		app: Type.Optional(Type.String({ description: "Optional app/process name for frontWindow capture." })),
	}),
	async execute(_id, params) {
		// Locate intentionally keeps frontWindow default — usually about a button in the active app.
		const located = await locateTarget(
			params.target,
			params.imagePath,
			params.scope === "screen" ? "screen" : "frontWindow",
			params.app,
		);
		const parsed = located.parsed;
		if (!parsed) {
			return result(
				`Could not parse VLM coordinate JSON.\nscreenshot: ${located.shot.path}\nraw:\n${compactText(located.raw, 800)}`,
				{ screenshot: located.shot, raw: compactText(located.raw, 800) },
				1500,
			);
		}
		return result(
			[
				`screenshot: ${located.shot.path}`,
				`file: ${basename(located.shot.path)}`,
				`found: ${Boolean(parsed.found)}`,
				`normalizedX: ${parsed.x}`,
				`normalizedY: ${parsed.y}`,
				`confidence: ${parsed.confidence}`,
				`reason: ${parsed.reason}`,
				...(typeof parsed.x === "number" && typeof parsed.y === "number"
					? (() => {
							const point = screenPointFromImageCoordinate(located.shot, parsed.x, parsed.y);
							return [
								`imagePixelX: ${Math.round(point.imageX)}`,
								`imagePixelY: ${Math.round(point.imageY)}`,
								`screenPointX: ${Math.round(point.x)}`,
								`screenPointY: ${Math.round(point.y)}`,
							];
						})()
					: []),
			].join("\n"),
			{ screenshot: located.shot, target: params.target, vlm: parsed, raw: compactText(located.raw, 800) },
			1500,
		);
	},
});

const macosDescribeFrontmost = defineTool({
	name: "macos_describe_frontmost",
	label: "Describe Front Window",
	description: "Describe the frontmost macOS app/window using accessibility names, roles, and button labels.",
	promptSnippet: "Inspect the frontmost app's accessible windows, buttons, text fields, and UI element names.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		limit: Type.Optional(Type.Number({ description: "Maximum number of UI element names to return.", default: 80 })),
	}),
	async execute(_id, params) {
		const limit = String(Math.max(1, Math.min(params.limit ?? 80, 200)));
		const text = await osascript(
			[
				"on run argv",
				"set maxItems to (item 1 of argv) as integer",
				'tell application "System Events"',
				"set p to first application process whose frontmost is true",
				'set out to "frontmost: " & name of p & linefeed',
				"repeat with w in windows of p",
				"try",
				'set out to out & "window: " & name of w & linefeed',
				"on error",
				'set out to out & "window: <unnamed>" & linefeed',
				"end try",
				"set countItems to 0",
				"repeat with e in entire contents of w",
				"if countItems is greater than or equal to maxItems then exit repeat",
				"try",
				"set n to name of e as text",
				"set r to role of e as text",
				'if n is not "" and n is not "missing value" then',
				'set out to out & r & ": " & n & linefeed',
				"set countItems to countItems + 1",
				"end if",
				"end try",
				"end repeat",
				"end repeat",
				"return out",
				"end tell",
				"end run",
			],
			[limit],
		);
		return result(text || "No accessibility UI elements were visible. macOS Accessibility permission may be needed.");
	},
});

const macosTypeText = defineTool({
	name: "macos_type_text",
	label: "Type Text",
	description: "Type text into the frontmost macOS app using System Events.",
	promptSnippet: "Type text into the frontmost macOS app.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		text: Type.String({ description: "Text to type into the focused control." }),
	}),
	async execute(_id, params) {
		await osascript(
			[
				"on run argv",
				'tell application "System Events" to keystroke item 1 of argv',
				"end run",
			],
			[params.text],
		);
		return result(`Typed ${params.text.length} characters.`);
	},
});

const macosPressKey = defineTool({
	name: "macos_press_key",
	label: "Press Key",
	description: "Press a key in the frontmost macOS app, optionally with modifiers.",
	promptSnippet: "Press keys such as tab, return, escape, arrows, or shortcuts like command+a.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		key: Type.String({ description: "Key name or single character. Supports return, tab, escape, arrows, delete, space, f1-f12, home, end, pageup, pagedown." }),
		modifiers: Type.Optional(Type.Array(Type.String({ description: "command, shift, option, control." }))),
	}),
	async execute(_id, params) {
		const key = params.key.toLowerCase();
		const modifiers = modifierList(params.modifiers);
		if (keyCodes[key] !== undefined) {
			await osascript([`tell application "System Events" to key code ${keyCodes[key]} using ${modifiers}`]);
		} else {
			await osascript(
				[
					"on run argv",
					`tell application "System Events" to keystroke item 1 of argv using ${modifiers}`,
					"end run",
				],
				[params.key],
			);
		}
		return result(`Pressed ${params.modifiers?.length ? `${params.modifiers.join("+")}+` : ""}${params.key}`);
	},
});

const macosHotkey = defineTool({
	name: "macos_hotkey",
	label: "Hotkey",
	description: "Press a hotkey combination string like 'cmd+shift+4' or 'ctrl+space'.",
	promptSnippet: "Press a hotkey combo like cmd+shift+4 or option+space.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		combo: Type.String({ description: "Hotkey combo, e.g. 'cmd+shift+4', 'ctrl+space', 'option+tab'." }),
	}),
	async execute(_id, params) {
		const parts = params.combo
			.split(/[+\-\s]+/)
			.map((p) => p.trim().toLowerCase())
			.filter(Boolean);
		if (parts.length === 0) {
			return result(`Empty hotkey combo: ${params.combo}`);
		}
		const modifierAliases = new Set(["command", "cmd", "shift", "option", "alt", "control", "ctrl"]);
		const modifiers = parts.filter((p) => modifierAliases.has(p));
		const keys = parts.filter((p) => !modifierAliases.has(p));
		const key = keys[keys.length - 1] ?? "";
		const modifierClause = modifierList(modifiers);
		if (keyCodes[key] !== undefined) {
			await osascript([`tell application "System Events" to key code ${keyCodes[key]} using ${modifierClause}`]);
		} else if (key.length === 1) {
			await osascript(
				[
					"on run argv",
					`tell application "System Events" to keystroke item 1 of argv using ${modifierClause}`,
					"end run",
				],
				[key],
			);
		} else {
			return result(`Unsupported hotkey key: ${key} (in '${params.combo}')`);
		}
		return result(`Pressed hotkey ${params.combo}`, { modifiers, key });
	},
});

const macosClickButton = defineTool({
	name: "macos_click_button",
	label: "Click Button",
	description: "Click the first accessible button or UI element in the frontmost/named app whose name contains a label.",
	promptSnippet: "Click a named button in a macOS app, such as Redact Now, when it is visible/accessibility-labeled.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		label: Type.String({ description: "Button/UI label substring to click, for example Redact Now." }),
		app: Type.Optional(Type.String({ description: "Optional process name. If omitted, uses the frontmost app." })),
	}),
	async execute(_id, params) {
		const text = await osascript(
			[
				"on run argv",
				"set targetLabel to item 1 of argv",
				"set appName to item 2 of argv",
				'tell application "System Events"',
				'if appName is "" then',
				"set p to first application process whose frontmost is true",
				"else",
				"set p to first application process whose name contains appName",
				"set frontmost of p to true",
				"delay 0.2",
				"end if",
				"repeat with w in windows of p",
				"repeat with e in entire contents of w",
				"try",
				"set n to name of e as text",
				"if n contains targetLabel then",
				"click e",
				'return "clicked: " & n & " in " & name of p',
				"end if",
				"end try",
				"end repeat",
				"end repeat",
				'error "No accessible UI element matched: " & targetLabel',
				"end tell",
				"end run",
			],
			[params.label, params.app ?? ""],
		);
		return result(text, { label: params.label, app: params.app ?? null });
	},
});

const macosClick = defineTool({
	name: "macos_click",
	label: "Click Coordinates",
	description: "Click absolute screen coordinates using cliclick (fallback: AppleScript).",
	promptSnippet: "Click absolute screen coordinates when the user supplied coordinates or after inspecting the UI.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		x: Type.Number({ description: "Absolute screen x coordinate." }),
		y: Type.Number({ description: "Absolute screen y coordinate." }),
	}),
	async execute(_id, params) {
		const method = await clickAt(params.x, params.y);
		return result(`Clicked at ${Math.round(params.x)}, ${Math.round(params.y)} via ${method}`, { ...params, method });
	},
});

const macosDrag = defineTool({
	name: "macos_drag",
	label: "Drag",
	description: "Drag from (x1,y1) to (x2,y2) using cliclick dd:/du:.",
	promptSnippet: "Drag from one screen coordinate to another (move sliders, reorder rows, draw selection).",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		x1: Type.Number({ description: "Start x." }),
		y1: Type.Number({ description: "Start y." }),
		x2: Type.Number({ description: "End x." }),
		y2: Type.Number({ description: "End y." }),
	}),
	async execute(_id, params) {
		const x1 = Math.round(params.x1);
		const y1 = Math.round(params.y1);
		const x2 = Math.round(params.x2);
		const y2 = Math.round(params.y2);
		await run("cliclick", [`dd:${x1},${y1}`, `du:${x2},${y2}`]);
		return result(`Dragged from (${x1},${y1}) to (${x2},${y2})`, { x1, y1, x2, y2 });
	},
});

const macosScroll = defineTool({
	name: "macos_scroll",
	label: "Scroll",
	description: "Move the cursor to (x,y) and scroll N steps (positive=down, negative=up) using AppleScript scroll events.",
	promptSnippet: "Scroll the area under (x,y) vertically by N steps.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		x: Type.Number({ description: "Cursor x before scrolling." }),
		y: Type.Number({ description: "Cursor y before scrolling." }),
		steps: Type.Number({ description: "Scroll steps. Positive scrolls down, negative scrolls up." }),
	}),
	async execute(_id, params) {
		const x = Math.round(params.x);
		const y = Math.round(params.y);
		const steps = Math.trunc(params.steps);
		// Move cursor without clicking, then synthesize page-down / page-up presses as a portable scroll proxy.
		await run("cliclick", [`m:${x},${y}`]);
		if (steps === 0) {
			return result(`Moved cursor to (${x},${y}); 0 scroll steps requested.`, { x, y, steps });
		}
		const keyCode = steps > 0 ? keyCodes.pagedown : keyCodes.pageup;
		const count = Math.min(Math.abs(steps), 50);
		for (let i = 0; i < count; i += 1) {
			await osascript([`tell application "System Events" to key code ${keyCode}`]);
		}
		return result(`Scrolled ${steps > 0 ? "down" : "up"} ${count} steps at (${x},${y})`, { x, y, steps, count });
	},
});

const macosDialogDismiss = defineTool({
	name: "macos_dialog_dismiss",
	label: "Dismiss Dialog",
	description: "Dismiss a frontmost dialog by pressing its default button (Return). Falls back to clicking common buttons.",
	promptSnippet: "Dismiss a frontmost dialog (presses Return; falls back to OK/Cancel/Dismiss).",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		button: Type.Optional(Type.String({ description: "Optional button label to click instead of Return (e.g. Cancel, Don't Save)." })),
	}),
	async execute(_id, params) {
		if (params.button) {
			try {
				const text = await osascript(
					[
						"on run argv",
						"set buttonLabel to item 1 of argv",
						'tell application "System Events"',
						"set p to first application process whose frontmost is true",
						"repeat with w in windows of p",
						"repeat with b in buttons of w",
						"try",
						"if name of b contains buttonLabel then",
						"click b",
						'return "clicked: " & name of b',
						"end if",
						"end try",
						"end repeat",
						"end repeat",
						'error "No button matching: " & buttonLabel',
						"end tell",
						"end run",
					],
					[params.button],
				);
				return result(text, { button: params.button });
			} catch (error) {
				return result(`Could not find button '${params.button}': ${(error as Error).message}`, { button: params.button });
			}
		}
		// No button specified — press Return to fire the default action.
		await osascript([`tell application "System Events" to key code ${keyCodes.return}`]);
		return result("Pressed Return to dismiss frontmost dialog", { button: "<default>" });
	},
});

const macosVlmClickTarget = defineTool({
	name: "macos_vlm_click_target",
	label: "VLM Click Target",
	description: "Capture the screen, use local Qwen VLM to locate a visible UI target, then click its center with cliclick.",
	promptSnippet: "Visually locate and click a target using Qwen VLM coordinates.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		target: Type.String({ description: "Visible target to click, for example 'Redact Now button'." }),
		app: Type.Optional(Type.String({ description: "Optional app/process to activate first, for example pre-redact." })),
		scope: Type.Optional(Type.String({ description: "screen or frontWindow. Defaults to frontWindow." })),
		dryRun: Type.Optional(Type.Boolean({ description: "If true, locate but do not click.", default: false })),
	}),
	async execute(id, params, signal, onUpdate, ctx) {
		if (params.app) {
			await macosActivate.execute(id, { app: params.app }, signal, onUpdate, ctx);
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		const located = await locateTarget(
			params.target,
			undefined,
			params.scope === "screen" ? "screen" : "frontWindow",
			params.app,
		);
		const parsed = located.parsed;
		if (!parsed || !parsed.found || typeof parsed.x !== "number" || typeof parsed.y !== "number") {
			return result(
				[
					`Target not clicked: ${params.target}`,
					`screenshot: ${located.shot.path}`,
					parsed ? `reason: ${parsed.reason}` : "reason: could not parse VLM coordinate JSON",
					`raw: ${compactText(located.raw, 600)}`,
				].join("\n"),
				{ screenshot: located.shot, target: params.target, vlm: parsed ?? null, raw: compactText(located.raw, 600) },
				1500,
			);
		}
		const point = screenPointFromImageCoordinate(located.shot, parsed.x, parsed.y);
		const x = Math.round(point.x);
		const y = Math.round(point.y);
		let clickMethod: string | null = null;
		if (!params.dryRun) {
			clickMethod = await clickAt(x, y);
		}
		return result(
			[
				params.dryRun ? "Located target but did not click." : `Clicked target via ${clickMethod}.`,
				`target: ${params.target}`,
				`screenPointX: ${x}`,
				`screenPointY: ${y}`,
				`normalizedX: ${parsed.x}`,
				`normalizedY: ${parsed.y}`,
				`imagePixelX: ${Math.round(point.imageX)}`,
				`imagePixelY: ${Math.round(point.imageY)}`,
				`confidence: ${parsed.confidence}`,
				`reason: ${parsed.reason}`,
				`screenshot: ${located.shot.path}`,
				`file: ${basename(located.shot.path)}`,
			].join("\n"),
			{
				screenshot: located.shot,
				target: params.target,
				x,
				y,
				vlm: parsed,
				raw: compactText(located.raw, 600),
				clicked: !params.dryRun,
				clickMethod,
			},
			1500,
		);
	},
});

const macosClipboardRead = defineTool({
	name: "macos_clipboard_read",
	label: "Read Clipboard",
	description: "Read the macOS clipboard as plain text via pbpaste.",
	promptSnippet: "Read the current macOS clipboard text.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({}),
	async execute() {
		const text = await runRaw("pbpaste", []);
		return result(text || "<clipboard empty>", { bytes: text.length }, 4000);
	},
});

const macosClipboardWrite = defineTool({
	name: "macos_clipboard_write",
	label: "Write Clipboard",
	description: "Write text to the macOS clipboard via pbcopy. Argument is passed safely via stdin.",
	promptSnippet: "Replace macOS clipboard contents with the given text.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		text: Type.String({ description: "Text to put on the clipboard." }),
	}),
	async execute(_id, params) {
		await new Promise<void>((resolve, reject) => {
			const child = execFile("pbcopy", [], { timeout: 5000 }, (error) => {
				if (error) reject(error);
				else resolve();
			});
			child.stdin?.end(params.text);
		});
		return result(`Wrote ${params.text.length} chars to clipboard`, { bytes: params.text.length });
	},
});

const macosNotificationSend = defineTool({
	name: "macos_notification_send",
	label: "Send Notification",
	description: "Show a macOS notification via terminal-notifier (preferred) or osascript fallback.",
	promptSnippet: "Show a macOS notification with a title and message.",
	promptGuidelines: commonGuidelines,
	parameters: Type.Object({
		title: Type.String({ description: "Notification title." }),
		message: Type.String({ description: "Notification body text." }),
		subtitle: Type.Optional(Type.String({ description: "Optional subtitle (terminal-notifier only)." })),
	}),
	async execute(_id, params) {
		const useTerminalNotifier = await commandExists("terminal-notifier");
		if (useTerminalNotifier) {
			const args = ["-title", params.title, "-message", params.message];
			if (params.subtitle) args.push("-subtitle", params.subtitle);
			await run("terminal-notifier", args, 5000);
			return result(`Sent notification via terminal-notifier: ${params.title}`, { via: "terminal-notifier", ...params });
		}
		await osascript(
			[
				"on run argv",
				'display notification (item 2 of argv) with title (item 1 of argv)',
				"end run",
			],
			[params.title, params.message],
		);
		return result(`Sent notification via osascript: ${params.title}`, { via: "osascript", ...params });
	},
});

export default function macosUiExtension(pi: ExtensionAPI) {
	for (const tool of [
		macosApps,
		macosActivate,
		macosAppLaunchWithArgs,
		macosFinderReveal,
		macosScreenshot,
		macosScreenshotWindowId,
		macosWindowList,
		macosDescribeFrontmost,
		qwenVlmDescribeScreen,
		qwenVlmDescribeLatest,
		qwenVlmLocateTarget,
		macosTypeText,
		macosPressKey,
		macosHotkey,
		macosClickButton,
		macosClick,
		macosDrag,
		macosScroll,
		macosDialogDismiss,
		macosVlmClickTarget,
		macosClipboardRead,
		macosClipboardWrite,
		macosNotificationSend,
	]) {
		pi.registerTool(tool);
	}

	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setStatus("macos-ui", "macOS UI tools loaded");
	});
}

export const __test = {
	compactText,
	extractFirstJson,
	screenPointFromImageCoordinate,
	summarizeWindowList,
	locateTarget,
	tools: {
		macosApps,
		macosActivate,
		macosAppLaunchWithArgs,
		macosFinderReveal,
		macosScreenshot,
		macosScreenshotWindowId,
		macosWindowList,
		macosDescribeFrontmost,
		qwenVlmDescribeScreen,
		qwenVlmDescribeLatest,
		qwenVlmLocateTarget,
		macosTypeText,
		macosPressKey,
		macosHotkey,
		macosClickButton,
		macosClick,
		macosDrag,
		macosScroll,
		macosDialogDismiss,
		macosVlmClickTarget,
		macosClipboardRead,
		macosClipboardWrite,
		macosNotificationSend,
	},
};
