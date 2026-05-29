import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, stat, writeFile, appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

// This extension is self-contained for screen/VLM helpers (it doesn't import
// from macos-ui.ts because that module only exports a handful of pure helpers
// publicly). It calls the same Qwen VLM HTTP server and screencapture binaries.

// ---- Config ---------------------------------------------------------------

const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const TOKEN_PATH = join(AGENT_DIR, "api-token.txt");
const LOG_PATH = join(AGENT_DIR, "api.log");
const AGENTS_DIR = process.env.PI_AGENTS_DIR ?? join(AGENT_DIR, "agents");
const DEFAULT_PORT = 8390;
const PORT = Number(process.env.PI_API_PORT ?? DEFAULT_PORT) || DEFAULT_PORT;
const MAX_RECURSIVE_DEPTH = 2;
const RATE_LIMIT_PER_MIN = 60;
const VERSION = "1.0.0";
const QWEN_VLM_BASE_URL = process.env.PI_QWEN_VLM_BASE_URL ?? "http://127.0.0.1:8080/v1";
const QWEN_VLM_MODEL =
	process.env.PI_QWEN_VLM_MODEL ?? `${process.env.HOME}/.cache/huggingface/hub/Qwen3.6-35B-A3B-4bit`;
const QWEN_MAX_TOKENS_CAP = 4096;
const QWEN_MAX_TOKENS_FLOOR = 256;
const QWEN_TIMEOUT_MS = Number(process.env.PI_QWEN_VLM_TIMEOUT_MS ?? 60_000) || 60_000;

// ---- Local helpers (mirror macos-ui patterns; we don't import its internals
// because they aren't exported) --------------------------------------------

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
const execFileAsync = promisify(execFile);

async function run(command: string, args: string[] = [], timeoutMs = 15000) {
	const { stdout, stderr } = await execFileAsync(command, args, {
		timeout: timeoutMs,
		maxBuffer: 8 * 1024 * 1024,
	});
	return { stdout: stdout.toString(), stderr: stderr.toString() };
}

async function ensureDir(dir: string) {
	await mkdir(dir, { recursive: true });
}

async function fileExists(path: string) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function loadOrCreateToken(): Promise<string> {
	await ensureDir(AGENT_DIR);
	if (await fileExists(TOKEN_PATH)) {
		const existing = (await readFile(TOKEN_PATH, "utf8")).trim();
		if (existing.length >= 32) return existing;
	}
	const token = randomBytes(64).toString("hex");
	await writeFile(TOKEN_PATH, token + "\n", { mode: 0o600 });
	return token;
}

async function rotateToken(): Promise<string> {
	const token = randomBytes(64).toString("hex");
	await writeFile(TOKEN_PATH, token + "\n", { mode: 0o600 });
	return token;
}

// ---- Audit log ------------------------------------------------------------

interface AuditEntry {
	ts: string;
	method: string;
	path: string;
	status: number;
	duration_ms: number;
	token_prefix: string | null;
	client_ip: string;
}

async function appendAudit(entry: AuditEntry) {
	try {
		await appendFile(LOG_PATH, JSON.stringify(entry) + "\n");
	} catch {
		// non-fatal
	}
}

// ---- Rate limiting (sliding window) --------------------------------------

const rateBuckets = new Map<string, number[]>();

function checkRate(key: string): boolean {
	const now = Date.now();
	const cutoff = now - 60_000;
	const arr = rateBuckets.get(key) ?? [];
	// drop expired
	let i = 0;
	while (i < arr.length && arr[i] < cutoff) i++;
	const trimmed = i === 0 ? arr : arr.slice(i);
	if (trimmed.length >= RATE_LIMIT_PER_MIN) {
		rateBuckets.set(key, trimmed);
		return false;
	}
	trimmed.push(now);
	rateBuckets.set(key, trimmed);
	return true;
}

// ---- HTTP utilities -------------------------------------------------------

function sendJson(res: ServerResponse, status: number, body: unknown) {
	const data = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(data).toString(),
	});
	res.end(data);
}

function isLocalhostHost(value: string | undefined): boolean {
	if (!value) return false;
	let host: string;
	try {
		host = new URL(`http://${value}`).hostname.toLowerCase();
	} catch {
		host = value.trim().toLowerCase();
	}
	return (
		host === "127.0.0.1" ||
		host === "localhost" ||
		host === "::1" ||
		host === "[::1]"
	);
}

function isLocalhostOrigin(value: string | undefined): boolean {
	if (!value) return true; // allow missing Origin (typical non-browser client)
	try {
		const u = new URL(value);
		return isLocalhostHost(u.host);
	} catch {
		return false;
	}
}

async function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > maxBytes) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function parseJsonBody<T = any>(text: string): T | undefined {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

// ---- RPC streaming client (for streaming /v1/prompt) ---------------------

interface PendingRpc {
	resolve: (data: any) => void;
	reject: (err: Error) => void;
}

class PiRpcStreamClient {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private buffer = "";
	private pending = new Map<string, PendingRpc>();
	private nextId = 1;
	public deltaListeners = new Set<(delta: string) => void>();
	public endListeners = new Set<(reason: string) => void>();
	public stderrChunks: string[] = [];

	async start(opts: { cwd?: string; model?: string; agent?: string; systemPrompt?: string }) {
		const args = ["--mode", "rpc"];
		if (opts.model) args.push("--model", opts.model);
		// Pi doesn't have a direct system-prompt CLI flag; we deliver via initial prompt prefix
		this.proc = spawn(process.execPath, [
			"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
			...args,
		], {
			cwd: opts.cwd ?? process.cwd(),
			env: { ...process.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.setEncoding("utf8");
		this.proc.stderr.setEncoding("utf8");
		// CRITICAL: manual newline splitter - do NOT use readline (it also splits on
		// U+2028/U+2029 which corrupts JSON containing those code points).
		this.proc.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			let idx: number;
			while ((idx = this.buffer.indexOf("\n")) !== -1) {
				const line = this.buffer.slice(0, idx);
				this.buffer = this.buffer.slice(idx + 1);
				if (line.length === 0) continue;
				this.handleLine(line);
			}
		});
		this.proc.stderr.on("data", (chunk: string) => {
			this.stderrChunks.push(chunk);
			if (this.stderrChunks.length > 200) this.stderrChunks.shift();
		});
		this.proc.on("exit", () => {
			for (const p of this.pending.values()) {
				p.reject(new Error("pi rpc process exited"));
			}
			this.pending.clear();
			for (const fn of this.endListeners) fn("process_exit");
		});
	}

	private handleLine(line: string) {
		let parsed: any;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (parsed?.type === "response" && typeof parsed.id === "string") {
			const p = this.pending.get(parsed.id);
			if (p) {
				this.pending.delete(parsed.id);
				if (parsed.success) p.resolve(parsed.data);
				else p.reject(new Error(parsed.error ?? "rpc error"));
			}
			return;
		}
		// Event stream: forward message text deltas
		if (parsed?.type === "message_update" && typeof parsed?.delta?.text === "string") {
			for (const fn of this.deltaListeners) fn(parsed.delta.text);
		}
		if (parsed?.type === "agent_end") {
			for (const fn of this.endListeners) fn("agent_end");
		}
	}

	async send(type: string, extra: Record<string, unknown> = {}): Promise<any> {
		if (!this.proc) throw new Error("rpc client not started");
		const id = String(this.nextId++);
		const payload = JSON.stringify({ id, type, ...extra }) + "\n";
		const promise = new Promise<any>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			setTimeout(() => {
				if (this.pending.has(id)) {
					this.pending.delete(id);
					reject(new Error(`rpc timeout: ${type}`));
				}
			}, 600_000);
		});
		this.proc.stdin.write(payload);
		return promise;
	}

	async stop() {
		if (!this.proc) return;
		try {
			this.proc.stdin.end();
		} catch {
			// ignore
		}
		this.proc.kill();
		this.proc = undefined;
	}
}

// Track open RPC sessions for /v1/sessions/{id}/steer
const liveRpcSessions = new Map<string, PiRpcStreamClient>();

// ---- In-process synchronous prompt via SDK -------------------------------

async function syncPrompt(opts: {
	prompt: string;
	systemPrompt?: string;
	model?: string;
}): Promise<string> {
	// Build effective prompt - if system prompt provided, prepend as a soft preamble
	// (createAgentSession doesn't take an explicit systemPrompt option; the
	// session's resource loader controls the base prompt. For per-request system
	// overrides we just prefix the user prompt with a delimited block.)
	const text =
		opts.systemPrompt && opts.systemPrompt.trim().length > 0
			? `<<<SYSTEM>>>\n${opts.systemPrompt}\n<<<END SYSTEM>>>\n\n${opts.prompt}`
			: opts.prompt;

	const { session } = await createAgentSession({
		// model resolved by name; if not provided fall back to session default
		// (createAgentSession expects a Model<any> object so we pass undefined here
		// and rely on settings/cli defaults when callers don't specify a model)
	});

	let collected = "";
	const unsubscribe = session.subscribe((event: any) => {
		if (event?.type === "message_update" && typeof event?.delta?.text === "string") {
			collected += event.delta.text;
		}
	});

	const done = new Promise<void>((resolve) => {
		const off = session.subscribe((event: any) => {
			if (event?.type === "agent_end") {
				off();
				resolve();
			}
		});
	});

	await session.prompt(text);
	await done;
	unsubscribe();
	const finalText = session.getLastAssistantText() ?? collected;
	session.dispose();
	return finalText;
}

// ---- VLM helpers (screen click / describe) -------------------------------

interface ShotInfo {
	path: string;
	width: number;
	height: number;
	bytes: number;
	scale: number;
	originX: number;
	originY: number;
	scope: "screen" | "frontWindow";
}

async function screenshotPath(prefix = "screen") {
	const dir = join(tmpdir(), "pi-api-server");
	await mkdir(dir, { recursive: true });
	return join(dir, `${prefix}-${Date.now()}.png`);
}

async function imageInfoLocal(path: string) {
	const fileInfo = await stat(path);
	const { stdout } = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path]).catch(() => ({ stdout: "", stderr: "" }));
	const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
	const height = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
	return { width, height, bytes: fileInfo.size };
}

async function captureScreen(scope: "screen" | "frontWindow"): Promise<ShotInfo> {
	const out = await screenshotPath(scope);
	if (scope === "screen") {
		await run("screencapture", ["-x", out]);
		const info = await imageInfoLocal(out);
		return { path: out, ...info, scale: 1, originX: 0, originY: 0, scope };
	}
	// frontWindow path: use osascript to get bounds (lightweight inline impl)
	const { stdout } = await run("osascript", [
		"-e",
		'tell application "System Events" to tell (first application process whose frontmost is true) to tell window 1 to set {x, y} to position',
		"-e",
		'tell application "System Events" to tell (first application process whose frontmost is true) to tell window 1 to set {w, h} to size',
		"-e",
		'return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text)',
	]).catch(() => ({ stdout: "0,0,1440,900", stderr: "" }));
	const parts = stdout.trim().split(",").map((p) => Number(p.trim()));
	const [x, y, w, h] = parts;
	await run("screencapture", ["-x", "-R", `${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`, out]);
	const info = await imageInfoLocal(out);
	const scale = w > 0 ? info.width / w : 1;
	return { path: out, ...info, scale, originX: x, originY: y, scope };
}

async function vlmCall(prompt: string, imagePath: string, maxTokens = 160) {
	const payload = {
		model: QWEN_VLM_MODEL,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: prompt },
					{ type: "image_url", image_url: { url: imagePath } },
				],
			},
		],
			max_tokens: Math.max(QWEN_MAX_TOKENS_FLOOR, Math.min(maxTokens, QWEN_MAX_TOKENS_CAP)),
			stream: false,
			temperature: 0.2,
			frequency_penalty: 0.5,
		};
	const response = await fetch(`${QWEN_VLM_BASE_URL}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
			signal: AbortSignal.timeout(QWEN_TIMEOUT_MS),
		});
	const body = (await response.text()).trim();
	if (!response.ok) throw new Error(`Qwen VLM HTTP ${response.status}: ${body.slice(0, 500)}`);
	const parsed = JSON.parse(body);
	return String(parsed.choices?.[0]?.message?.content ?? body).trim();
}

function extractFirstJson(text: string): any | undefined {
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

function screenPoint(shot: ShotInfo, x: number, y: number) {
	const imageX = x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? (x / 1000) * shot.width : x;
	const imageY = x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? (y / 1000) * shot.height : y;
	return {
		x: shot.originX + imageX / (shot.scale || 1),
		y: shot.originY + imageY / (shot.scale || 1),
	};
}

async function vlmClick(target: string, app?: string, dryRun?: boolean) {
	if (app) {
		await run("open", ["-a", app]).catch(() => undefined);
		await new Promise((r) => setTimeout(r, 500));
	}
	const shot = await captureScreen("frontWindow").catch(() => captureScreen("screen"));
	const prompt = [
		"You are controlling a macOS desktop by screenshot coordinates.",
		`Screenshot size is ${shot.width}x${shot.height} pixels.`,
		`Find the UI target: ${target}`,
		"Return normalized 0-1000 visual coords.",
		'Return ONLY: {"found":true,"x":..,"y":..,"confidence":0.0,"reason":""} or {"found":false,"x":null,"y":null,"confidence":0.0,"reason":""}',
	].join("\n");
	const raw = await vlmCall(prompt, shot.path, 120);
	const parsed = extractFirstJson(raw);
	if (!parsed || !parsed.found || typeof parsed.x !== "number" || typeof parsed.y !== "number") {
		return { clicked: false, x: null, y: null, screenshot_path: shot.path, reason: parsed?.reason ?? "VLM did not locate target" };
	}
	const pt = screenPoint(shot, parsed.x, parsed.y);
	const x = Math.round(pt.x);
	const y = Math.round(pt.y);
	if (!dryRun) {
		await run("osascript", ["-e", `tell application "System Events" to click at {${x}, ${y}}`]).catch(() => undefined);
	}
	return { clicked: !dryRun, x, y, screenshot_path: shot.path, confidence: parsed.confidence };
}

async function vlmDescribe(prompt: string | undefined, scope: "screen" | "frontWindow") {
	const shot = await captureScreen(scope);
	const q = prompt ?? "Describe this macOS screenshot for an automation agent in <=8 compact bullet lines.";
	const text = await vlmCall(q, shot.path, 240);
	return { screenshot_path: shot.path, text };
}

// ---- Bash with safety hook -----------------------------------------------

interface BashResult {
	stdout: string;
	stderr: string;
	exit_code: number;
}

interface SafetyDecision {
	allowed: boolean;
	reason?: string;
}

// The safety extension may register a global function on `globalThis`. We
// honor it if present; otherwise default to a tiny local blocklist so we
// don't ship a wide-open shell over HTTP.
function checkBashSafety(command: string): SafetyDecision {
	const safety = (globalThis as any).__piSafetyCheckBash as
		| ((cmd: string) => SafetyDecision)
		| undefined;
	if (typeof safety === "function") {
		try {
			return safety(command);
		} catch {
			return { allowed: false, reason: "safety check threw" };
		}
	}
	// Minimal default blocklist
	const blocked = [
		/\brm\s+-rf\s+\/(?!\S)/,
		/\bmkfs\b/,
		/\bdd\s+if=.*of=\/dev\//,
		/:\(\)\s*\{\s*:\|:&\s*\};:/, // fork bomb
		/\bsudo\b/,
		/\bcurl\b.*\|\s*(sh|bash|zsh)\b/,
		/\bwget\b.*\|\s*(sh|bash|zsh)\b/,
	];
	for (const pat of blocked) {
		if (pat.test(command)) return { allowed: false, reason: `blocked by default policy: ${pat}` };
	}
	return { allowed: true };
}

async function runBash(command: string, timeoutMs: number): Promise<BashResult> {
	const safety = checkBashSafety(command);
	if (!safety.allowed) {
		// signal via a sentinel exit_code; the route handler maps to HTTP 403
		return { stdout: "", stderr: `BLOCKED: ${safety.reason}`, exit_code: -403 };
	}
	const result = await execFileAsync("/bin/zsh", ["-lc", command], {
		timeout: timeoutMs,
		maxBuffer: 8 * 1024 * 1024,
	}).then(
		(r) => ({ stdout: r.stdout.toString(), stderr: r.stderr.toString(), exit_code: 0 }),
		(err: any) => ({
			stdout: typeof err.stdout === "string" ? err.stdout : (err.stdout?.toString?.() ?? ""),
			stderr: typeof err.stderr === "string" ? err.stderr : (err.stderr?.toString?.() ?? err.message ?? ""),
			exit_code: typeof err.code === "number" ? err.code : 1,
		}),
	);
	return result;
}

// ---- Server state --------------------------------------------------------

interface ServerState {
	server: Server | undefined;
	startedAt: number;
	token: string;
	requestCount: number;
	model: string | undefined;
}

const state: ServerState = {
	server: undefined,
	startedAt: Date.now(),
	token: "",
	requestCount: 0,
	model: undefined,
};

// ---- Request dispatch ----------------------------------------------------

async function listAgents(): Promise<string[]> {
	try {
		const entries = await readdir(AGENTS_DIR, { withFileTypes: true });
		return entries
			.filter((e) => e.isDirectory() || e.name.endsWith(".md"))
			.map((e) => e.name.replace(/\.md$/, ""));
	} catch {
		return [];
	}
}

function startSseHeaders(res: ServerResponse) {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
}

function sseWrite(res: ServerResponse, data: unknown) {
	res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
	const started = Date.now();
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
	const path = url.pathname;
	const method = (req.method ?? "GET").toUpperCase();
	const clientIp = (req.socket.remoteAddress ?? "?").replace(/^::ffff:/, "");
	const authHeader = (req.headers["authorization"] as string | undefined) ?? "";
	const tokenPresented =
		authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
	const tokenPrefix = tokenPresented ? tokenPresented.slice(0, 8) : null;

	let status = 500;
	let routeHandled = false;

	const audit = async (s: number) => {
		await appendAudit({
			ts: new Date().toISOString(),
			method,
			path,
			status: s,
			duration_ms: Date.now() - started,
			token_prefix: tokenPrefix,
			client_ip: clientIp,
		});
	};

	try {
		// Localhost enforcement (DNS rebinding defense)
		const hostHdr = req.headers.host as string | undefined;
		const originHdr = req.headers.origin as string | undefined;
		if (!isLocalhostHost(hostHdr) || !isLocalhostOrigin(originHdr)) {
			status = 403;
			routeHandled = true;
			sendJson(res, status, { error: "forbidden: non-localhost host/origin" });
			return;
		}

		// Recursion depth guard
		const depthHdr = Number(req.headers["x-pi-recursive-depth"]);
		if (Number.isFinite(depthHdr) && depthHdr > MAX_RECURSIVE_DEPTH) {
			status = 508;
			routeHandled = true;
			sendJson(res, status, { error: "loop detected: X-Pi-Recursive-Depth > 2" });
			return;
		}

		// Health endpoint - no auth
		if (method === "GET" && path === "/v1/health") {
			status = 200;
			routeHandled = true;
			state.requestCount++;
			sendJson(res, status, {
				status: "ok",
				version: VERSION,
				uptime_s: Math.floor((Date.now() - state.startedAt) / 1000),
				model: state.model ?? null,
			});
			return;
		}

		// Auth required for everything else
		if (!tokenPresented || tokenPresented !== state.token) {
			status = 401;
			routeHandled = true;
			sendJson(res, status, { error: "unauthorized" });
			return;
		}

		// Rate limit per token
		if (!checkRate(tokenPresented)) {
			status = 429;
			routeHandled = true;
			sendJson(res, status, { error: "rate limit exceeded (60/min)" });
			return;
		}

		state.requestCount++;

		if (method === "GET" && path === "/v1/agents") {
			const agents = await listAgents();
			status = 200;
			routeHandled = true;
			sendJson(res, status, { agents });
			return;
		}

		if (method === "POST" && path === "/v1/prompt") {
			const body = parseJsonBody<{
				prompt: string;
				agent?: string;
				system_prompt?: string;
				model?: string;
				stream?: boolean;
			}>(await readBody(req));
			if (!body?.prompt || typeof body.prompt !== "string") {
				status = 400;
				routeHandled = true;
				sendJson(res, status, { error: "missing or invalid 'prompt'" });
				return;
			}

			if (body.stream) {
				status = 200;
				routeHandled = true;
				startSseHeaders(res);
				const client = new PiRpcStreamClient();
				const sessionKey = randomBytes(8).toString("hex");
				liveRpcSessions.set(sessionKey, client);
				try {
					await client.start({
						model: body.model,
						agent: body.agent,
						systemPrompt: body.system_prompt,
					});
					sseWrite(res, { session_id: sessionKey });
					client.deltaListeners.add((delta) => sseWrite(res, { delta }));
					await new Promise<void>(async (resolve) => {
						client.endListeners.add(() => resolve());
						try {
							const promptText = body.system_prompt
								? `<<<SYSTEM>>>\n${body.system_prompt}\n<<<END SYSTEM>>>\n\n${body.prompt}`
								: body.prompt;
							await client.send("prompt", { message: promptText });
						} catch (err: any) {
							sseWrite(res, { error: String(err?.message ?? err) });
							resolve();
						}
					});
					sseWrite(res, { done: true });
				} catch (err: any) {
					sseWrite(res, { error: String(err?.message ?? err) });
				} finally {
					liveRpcSessions.delete(sessionKey);
					await client.stop().catch(() => undefined);
					res.end();
				}
				return;
			}

			// Sync path: in-process SDK call
			try {
				const text = await syncPrompt({
					prompt: body.prompt,
					systemPrompt: body.system_prompt,
					model: body.model,
				});
				status = 200;
				routeHandled = true;
				sendJson(res, status, { text });
			} catch (err: any) {
				status = 500;
				routeHandled = true;
				sendJson(res, status, { error: String(err?.message ?? err) });
			}
			return;
		}

		if (method === "POST" && path === "/v1/screen/click") {
			const body = parseJsonBody<{ target: string; app?: string; dryRun?: boolean }>(
				await readBody(req),
			);
			if (!body?.target) {
				status = 400;
				routeHandled = true;
				sendJson(res, status, { error: "missing 'target'" });
				return;
			}
			try {
				const result = await vlmClick(body.target, body.app, body.dryRun);
				status = 200;
				routeHandled = true;
				sendJson(res, status, result);
			} catch (err: any) {
				status = 500;
				routeHandled = true;
				sendJson(res, status, { error: String(err?.message ?? err) });
			}
			return;
		}

		if (method === "POST" && path === "/v1/screen/describe") {
			const body = parseJsonBody<{ prompt?: string; scope?: "screen" | "frontWindow" }>(
				await readBody(req),
			);
			try {
				const result = await vlmDescribe(body?.prompt, body?.scope === "screen" ? "screen" : "frontWindow");
				status = 200;
				routeHandled = true;
				sendJson(res, status, result);
			} catch (err: any) {
				status = 500;
				routeHandled = true;
				sendJson(res, status, { error: String(err?.message ?? err) });
			}
			return;
		}

		if (method === "POST" && path === "/v1/bash") {
			const body = parseJsonBody<{ command: string; timeout_ms?: number }>(await readBody(req));
			if (!body?.command || typeof body.command !== "string") {
				status = 400;
				routeHandled = true;
				sendJson(res, status, { error: "missing 'command'" });
				return;
			}
			const timeout = Math.max(100, Math.min(body.timeout_ms ?? 30_000, 600_000));
			const result = await runBash(body.command, timeout);
			if (result.exit_code === -403) {
				status = 403;
				routeHandled = true;
				sendJson(res, status, { error: "safety blocked", reason: result.stderr });
				return;
			}
			status = 200;
			routeHandled = true;
			sendJson(res, status, result);
			return;
		}

		const steerMatch = path.match(/^\/v1\/sessions\/([^/]+)\/steer$/);
		if (method === "POST" && steerMatch) {
			const id = steerMatch[1];
			const client = liveRpcSessions.get(id);
			if (!client) {
				status = 404;
				routeHandled = true;
				sendJson(res, status, { error: "unknown session" });
				return;
			}
			const body = parseJsonBody<{ message: string }>(await readBody(req));
			if (!body?.message) {
				status = 400;
				routeHandled = true;
				sendJson(res, status, { error: "missing 'message'" });
				return;
			}
			try {
				await client.send("steer", { message: body.message });
				status = 200;
				routeHandled = true;
				sendJson(res, status, { ok: true });
			} catch (err: any) {
				status = 500;
				routeHandled = true;
				sendJson(res, status, { error: String(err?.message ?? err) });
			}
			return;
		}

		status = 404;
		routeHandled = true;
		sendJson(res, status, { error: "not found" });
	} catch (err: any) {
		status = 500;
		if (!routeHandled) {
			try {
				sendJson(res, status, { error: String(err?.message ?? err) });
			} catch {
				// ignore
			}
		}
	} finally {
		await audit(status);
	}
}

// ---- Lifecycle -----------------------------------------------------------

async function startServer(): Promise<void> {
	state.token = await loadOrCreateToken();
	state.startedAt = Date.now();
	state.server = createServer((req, res) => {
		handleRequest(req, res).catch((err) => {
			try {
				sendJson(res, 500, { error: String(err?.message ?? err) });
			} catch {
				// ignore
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		state.server!.once("error", reject);
		state.server!.listen(PORT, "127.0.0.1", () => {
			state.server!.off("error", reject);
			resolve();
		});
	});
}

async function stopServer(): Promise<void> {
	for (const client of liveRpcSessions.values()) {
		await client.stop().catch(() => undefined);
	}
	liveRpcSessions.clear();
	if (state.server) {
		await new Promise<void>((resolve) => state.server!.close(() => resolve()));
		state.server = undefined;
	}
}

// ---- Pi-side tools (so pi can introspect / rotate token) -----------------

const piApiStatus = defineTool({
	name: "pi_api_status",
	label: "Pi API Status",
	description: "Report status of the local Pi HTTP API server (port, uptime, request count).",
	promptSnippet: "Check whether the local Pi HTTP API server is running.",
	parameters: Type.Object({}),
	async execute() {
		const payload = {
			listening: Boolean(state.server),
			port: PORT,
			token_present: Boolean(state.token),
			request_count: state.requestCount,
			uptime_s: Math.floor((Date.now() - state.startedAt) / 1000),
		};
		return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], details: payload };
	},
});

const piApiTokenRotate = defineTool({
	name: "pi_api_token_rotate",
	label: "Pi API Rotate Token",
	description: "Generate a new bearer token for the local Pi HTTP API and persist it (admin).",
	promptSnippet: "Rotate the Pi HTTP API bearer token. Returns the new token in plaintext.",
	parameters: Type.Object({}),
	async execute() {
		const token = await rotateToken();
		state.token = token;
		return {
			content: [
				{
					type: "text" as const,
					text: `New token written to ${TOKEN_PATH}\nprefix: ${token.slice(0, 8)}…`,
				},
			],
			details: { token_path: TOKEN_PATH, token_prefix: token.slice(0, 8) },
		};
	},
});

// ---- Extension entrypoint ------------------------------------------------

export default function apiServerExtension(pi: ExtensionAPI) {
	pi.registerTool(piApiStatus);
	pi.registerTool(piApiTokenRotate);

	pi.on("session_start", async (_event, ctx) => {
		try {
			await startServer();
			ctx.ui.setStatus(
				"api-server",
				`Pi API listening on 127.0.0.1:${PORT} (token at ${TOKEN_PATH})`,
			);
		} catch (err: any) {
			ctx.ui.setStatus("api-server", `Pi API failed to start: ${err?.message ?? err}`);
		}
	});

	pi.on("session_shutdown", async () => {
		await stopServer();
	});
}

export const __test = {
	checkRate,
	checkBashSafety,
	extractFirstJson,
	screenPoint,
	isLocalhostHost,
	isLocalhostOrigin,
	loadOrCreateToken,
	rotateToken,
	syncPrompt,
};
