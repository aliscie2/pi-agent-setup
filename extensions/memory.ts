import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type BeforeAgentStartEventResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOME = homedir();
const PI_MEMORY_DIR = join(HOME, ".pi", "agent", "memory");
const PI_INDEX_FILE = join(PI_MEMORY_DIR, "MEMORY.md");
const CLAUDE_MEMORY_DIR = join(HOME, ".claude", "projects", "-Users-<your-username>", "memory");
const CLAUDE_INDEX_FILE = join(CLAUDE_MEMORY_DIR, "MEMORY.md");

const TOKEN_BUDGET = 3000;
const CHARS_PER_TOKEN = 4;
const CHAR_BUDGET = TOKEN_BUDGET * CHARS_PER_TOKEN;
const LINKED_SNIPPET_CHARS = 1500;
const RECALL_SNIPPET_CHARS = 240;

const VALID_TYPES = new Set(["user", "feedback", "project", "reference"]);

interface MemoryFrontmatter {
	name?: string;
	description?: string;
	type?: string;
	[key: string]: unknown;
}

interface MemoryFile {
	path: string;
	filename: string;
	frontmatter: MemoryFrontmatter;
	body: string;
	raw: string;
}

let cachedMemoryBlock: string | undefined;

async function ensureDir(dir: string) {
	await mkdir(dir, { recursive: true });
}

async function pathExists(path: string) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function readIfExists(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

function parseFrontmatter(raw: string): { frontmatter: MemoryFrontmatter; body: string } {
	if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
		return { frontmatter: {}, body: raw };
	}
	const end = raw.indexOf("\n---", 4);
	if (end === -1) {
		return { frontmatter: {}, body: raw };
	}
	const fmText = raw.slice(4, end).trim();
	const bodyStart = raw.indexOf("\n", end + 4);
	const body = bodyStart === -1 ? "" : raw.slice(bodyStart + 1);
	const frontmatter: MemoryFrontmatter = {};
	let currentKey: string | undefined;
	for (const line of fmText.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const indented = /^\s+/.test(line);
		const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (m) {
			const key = m[1];
			const value = m[2].trim();
			if (indented && currentKey) {
				// nested under metadata: keep as flat key under known parent
				const parent = (frontmatter[currentKey] ??= {}) as Record<string, unknown>;
				if (typeof parent === "object" && parent !== null) {
					(parent as Record<string, unknown>)[key] = value || undefined;
				}
			} else {
				currentKey = key;
				if (value === "") {
					frontmatter[key] = {};
				} else {
					frontmatter[key] = stripQuotes(value);
				}
			}
		}
	}
	// Flatten metadata.type into top-level type if present
	const md = frontmatter.metadata as Record<string, unknown> | undefined;
	if (md && typeof md === "object") {
		if (!frontmatter.type && typeof md.type === "string") {
			frontmatter.type = md.type;
		}
	}
	return { frontmatter, body };
}

function stripQuotes(value: string): string {
	if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
		return value.slice(1, -1);
	}
	return value;
}

function kebab(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

async function listMemoryFiles(dir: string): Promise<MemoryFile[]> {
	if (!(await pathExists(dir))) return [];
	const entries = await readdir(dir);
	const out: MemoryFile[] = [];
	for (const filename of entries) {
		if (!filename.endsWith(".md")) continue;
		if (filename === "MEMORY.md") continue;
		const path = join(dir, filename);
		const raw = await readIfExists(path);
		if (raw === undefined) continue;
		const { frontmatter, body } = parseFrontmatter(raw);
		out.push({ path, filename, frontmatter, body, raw });
	}
	return out;
}

function indexEntriesFromFiles(files: MemoryFile[]): string[] {
	return files.map((f) => {
		const title = (f.frontmatter.name as string | undefined) ?? f.filename.replace(/\.md$/, "");
		const desc = (f.frontmatter.description as string | undefined) ?? "";
		const hook = desc.length > 140 ? `${desc.slice(0, 137)}...` : desc;
		return `- [${title}](${f.filename}) — ${hook}`;
	});
}

async function rebuildPiIndex(): Promise<void> {
	const files = await listMemoryFiles(PI_MEMORY_DIR);
	const lines = [
		"<!-- Pi persistent memory index. Managed by ~/.pi/agent/extensions/memory.ts -->",
		"<!-- Entries: - [Title](file.md) — one-line hook -->",
		"",
		...indexEntriesFromFiles(files),
		"",
	];
	await writeFile(PI_INDEX_FILE, lines.join("\n"), "utf8");
}

function trimChars(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 40)).trimEnd()}\n[truncated ${text.length - max} chars]`;
}

interface LoadedSection {
	header: string;
	body: string;
}

async function loadSection(label: string, indexPath: string, dir: string): Promise<LoadedSection | undefined> {
	const index = await readIfExists(indexPath);
	if (index === undefined && !(await pathExists(dir))) return undefined;
	const files = await listMemoryFiles(dir);
	const lines: string[] = [];
	lines.push(`### ${label} index (${indexPath})`);
	lines.push(index?.trim() || "(empty)");
	if (files.length) {
		lines.push("");
		lines.push(`### ${label} entries`);
		for (const f of files) {
			const title = (f.frontmatter.name as string | undefined) ?? f.filename.replace(/\.md$/, "");
			const type = (f.frontmatter.type as string | undefined) ?? "unknown";
			const desc = (f.frontmatter.description as string | undefined) ?? "";
			lines.push(`--- ${label} :: ${title} [${type}] :: ${f.filename}`);
			if (desc) lines.push(`description: ${desc}`);
			lines.push(trimChars(f.body.trim(), LINKED_SNIPPET_CHARS));
			lines.push("");
		}
	}
	return { header: label, body: lines.join("\n").trim() };
}

async function buildMemoryBlock(): Promise<string> {
	await ensureDir(PI_MEMORY_DIR);
	const pi = await loadSection("Pi memory", PI_INDEX_FILE, PI_MEMORY_DIR);
	const claude = await loadSection("Claude Code shared memory (read-only mirror)", CLAUDE_INDEX_FILE, CLAUDE_MEMORY_DIR);
	const parts: string[] = [];
	if (pi) parts.push(pi.body);
	let total = pi ? pi.body.length : 0;
	if (claude) {
		const remaining = CHAR_BUDGET - total - 200;
		if (remaining > 400) {
			parts.push(trimChars(claude.body, remaining));
			total += Math.min(claude.body.length, remaining);
		} else {
			parts.push("[Claude Code shared memory omitted: Pi memory used the full budget. Use pi_memory_recall to query.]");
		}
	}
	const block = parts.join("\n\n");
	if (block.length > CHAR_BUDGET) {
		return trimChars(block, CHAR_BUDGET);
	}
	return block;
}

function formatInjected(block: string): string {
	if (!block.trim()) {
		return "## Persistent memory (read-only context, may be stale — verify before acting on specifics)\n(no stored memories)";
	}
	return `## Persistent memory (read-only context, may be stale — verify before acting on specifics)\n${block}`;
}

function memoryFileMarkdown(input: {
	name: string;
	description: string;
	type: string;
	content: string;
}): string {
	const fm = [
		"---",
		`name: ${input.name}`,
		`description: ${input.description}`,
		"metadata:",
		`  type: ${input.type}`,
		"---",
		"",
		input.content.trim(),
		"",
	];
	return fm.join("\n");
}

async function nameCollidesAnywhere(slug: string): Promise<{ collides: boolean; where?: string }> {
	// Check both kebab and snake variants — Claude Code uses snake_case filenames.
	const variants = new Set([`${slug}.md`, `${slug.replace(/-/g, "_")}.md`, `${slug.replace(/_/g, "-")}.md`]);
	for (const filename of variants) {
		const piPath = join(PI_MEMORY_DIR, filename);
		if (await pathExists(piPath)) return { collides: true, where: piPath };
		const claudePath = join(CLAUDE_MEMORY_DIR, filename);
		if (await pathExists(claudePath)) return { collides: true, where: claudePath };
	}
	return { collides: false };
}

function toolResult(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

const pi_memory_save = defineTool({
	name: "pi_memory_save",
	label: "Memory Save",
	description: "Save a persistent Pi memory file (user/feedback/project/reference) to ~/.pi/agent/memory/.",
	promptSnippet: "Save a durable memory (user preference, project fact, feedback, or reference) for future sessions.",
	parameters: Type.Object({
		type: Type.String({ description: "One of: user, feedback, project, reference." }),
		name: Type.String({ description: "Short kebab-case slug used for the filename. Will be kebab-cased automatically." }),
		description: Type.String({ description: "One-line summary (<=150 chars) shown in the memory index." }),
		content: Type.String({ description: "Markdown body. Link related memories with [[name]]." }),
	}),
	async execute(_id, params) {
		const type = params.type.toLowerCase();
		if (!VALID_TYPES.has(type)) {
			return toolResult(`Invalid type "${params.type}". Must be one of: ${[...VALID_TYPES].join(", ")}.`);
		}
		const slug = kebab(params.name);
		if (!slug) {
			return toolResult(`Invalid name "${params.name}" — must contain alphanumerics.`);
		}
		const filename = `${slug}.md`;
		const collision = await nameCollidesAnywhere(slug);
		if (collision.collides) {
			return toolResult(
				`Refusing to overwrite ${collision.where}. Pick a different name or use pi_memory_update (not yet implemented — for now: pi_memory_remove then pi_memory_save).`,
				{ collision: collision.where },
			);
		}
		await ensureDir(PI_MEMORY_DIR);
		const path = join(PI_MEMORY_DIR, filename);
		const markdown = memoryFileMarkdown({
			name: slug,
			description: params.description.replace(/\s+/g, " ").trim().slice(0, 240),
			type,
			content: params.content,
		});
		await writeFile(path, markdown, "utf8");
		await rebuildPiIndex();
		cachedMemoryBlock = undefined;
		return toolResult(`Saved Pi memory ${slug} [${type}] → ${path}`, { path, name: slug, type });
	},
});

const pi_memory_recall = defineTool({
	name: "pi_memory_recall",
	label: "Memory Recall",
	description: "Search Pi memory (and the read-only Claude Code mirror) by substring across name/description/content.",
	promptSnippet: "Search the persistent memory store for relevant entries by keyword.",
	parameters: Type.Object({
		query: Type.String({ description: "Substring to search for (case-insensitive). Multiple tokens scored separately." }),
		limit: Type.Optional(Type.Number({ description: "Max results to return (default 5).", default: 5 })),
	}),
	async execute(_id, params) {
		const limit = Math.max(1, Math.min(params.limit ?? 5, 25));
		const tokens = params.query
			.toLowerCase()
			.split(/\s+/)
			.map((t) => t.trim())
			.filter((t) => t.length > 0);
		if (tokens.length === 0) {
			return toolResult("Empty query.");
		}
		const piFiles = (await listMemoryFiles(PI_MEMORY_DIR)).map((f) => ({ file: f, source: "pi" as const }));
		const claudeFiles = (await listMemoryFiles(CLAUDE_MEMORY_DIR)).map((f) => ({ file: f, source: "claude" as const }));
		const all = [...piFiles, ...claudeFiles];
		const scored = all
			.map(({ file, source }) => {
				const hay = `${file.filename}\n${(file.frontmatter.name as string | undefined) ?? ""}\n${(file.frontmatter.description as string | undefined) ?? ""}\n${file.body}`.toLowerCase();
				let score = 0;
				for (const t of tokens) {
					let i = 0;
					while ((i = hay.indexOf(t, i)) !== -1) {
						score++;
						i += t.length;
					}
				}
				const sourceBonus = source === "pi" ? 0.1 : 0;
				return { file, source, score: score + sourceBonus };
			})
			.filter((entry) => entry.score >= 1)
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);

		if (scored.length === 0) {
			return toolResult(`No matches for "${params.query}".`);
		}
		const lines = scored.map((entry) => {
			const name = (entry.file.frontmatter.name as string | undefined) ?? entry.file.filename.replace(/\.md$/, "");
			const desc = (entry.file.frontmatter.description as string | undefined) ?? "";
			const snippet = entry.file.body.replace(/\s+/g, " ").trim().slice(0, RECALL_SNIPPET_CHARS);
			return `- [${entry.source}] ${name} (score ${Math.floor(entry.score)})\n  description: ${desc}\n  path: ${entry.file.path}\n  snippet: ${snippet}`;
		});
		return toolResult(lines.join("\n"), {
			results: scored.map((entry) => ({
				name: (entry.file.frontmatter.name as string | undefined) ?? entry.file.filename.replace(/\.md$/, ""),
				description: (entry.file.frontmatter.description as string | undefined) ?? "",
				snippet: entry.file.body.replace(/\s+/g, " ").trim().slice(0, RECALL_SNIPPET_CHARS),
				path: entry.file.path,
				source: entry.source,
			})),
		});
	},
});

const pi_memory_list = defineTool({
	name: "pi_memory_list",
	label: "Memory List",
	description: "List all Pi memory entries with type and one-line description.",
	promptSnippet: "List every stored Pi memory with its type and one-line description.",
	parameters: Type.Object({}),
	async execute() {
		const files = await listMemoryFiles(PI_MEMORY_DIR);
		if (files.length === 0) {
			return toolResult("Pi memory is empty.");
		}
		const lines = files.map((f) => {
			const name = (f.frontmatter.name as string | undefined) ?? f.filename.replace(/\.md$/, "");
			const type = (f.frontmatter.type as string | undefined) ?? "unknown";
			const desc = (f.frontmatter.description as string | undefined) ?? "";
			return `- ${name} [${type}] — ${desc}`;
		});
		return toolResult(lines.join("\n"), { count: files.length });
	},
});

const pi_memory_remove = defineTool({
	name: "pi_memory_remove",
	label: "Memory Remove",
	description: "Delete a Pi memory file by name and rebuild the index. Refuses to touch the Claude Code mirror.",
	promptSnippet: "Delete a stored Pi memory entry by name.",
	parameters: Type.Object({
		name: Type.String({ description: "The kebab-case slug of the memory to remove (without .md)." }),
	}),
	async execute(_id, params) {
		const slug = kebab(params.name);
		if (!slug) {
			return toolResult(`Invalid name "${params.name}".`);
		}
		const path = join(PI_MEMORY_DIR, `${slug}.md`);
		if (!(await pathExists(path))) {
			return toolResult(`No Pi memory at ${path}.`);
		}
		await rm(path);
		await rebuildPiIndex();
		cachedMemoryBlock = undefined;
		return toolResult(`Removed Pi memory ${slug}.`, { path });
	},
});

export default function memoryExtension(pi: ExtensionAPI) {
	for (const tool of [pi_memory_save, pi_memory_recall, pi_memory_list, pi_memory_remove]) {
		pi.registerTool(tool);
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			await ensureDir(PI_MEMORY_DIR);
			if (!(await pathExists(PI_INDEX_FILE))) {
				await rebuildPiIndex();
			}
			cachedMemoryBlock = await buildMemoryBlock();
			const tokenEstimate = Math.round(cachedMemoryBlock.length / CHARS_PER_TOKEN);
			ctx.ui.setStatus("pi-memory", `memory loaded (~${tokenEstimate} tok)`);
		} catch (error) {
			cachedMemoryBlock = "";
			ctx.ui.setStatus("pi-memory", `memory load failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	});

	pi.on("before_agent_start", async (event): Promise<BeforeAgentStartEventResult | void> => {
		if (cachedMemoryBlock === undefined) {
			cachedMemoryBlock = await buildMemoryBlock();
		}
		if (!cachedMemoryBlock.trim()) return;
		const injection = formatInjected(cachedMemoryBlock);
		const newSystemPrompt = `${event.systemPrompt}\n\n${injection}`;
		return { systemPrompt: newSystemPrompt };
	});
}

export const __test = {
	PI_MEMORY_DIR,
	CLAUDE_MEMORY_DIR,
	parseFrontmatter,
	kebab,
	buildMemoryBlock,
	formatInjected,
	memoryFileMarkdown,
	tools: { pi_memory_save, pi_memory_recall, pi_memory_list, pi_memory_remove },
};

export { basename };
