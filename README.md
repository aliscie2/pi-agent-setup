# Pi Agent — Multi-Agent, Full Computer Control, API-Exposed

Pi (`@earendil-works/pi-coding-agent` v0.74.0) is the user's local autonomous
coding agent. This setup at `~/.pi/agent/` turns the stock `pi` CLI into a
multi-agent orchestrator that controls macOS end-to-end, classifies incoming
work into specialist subagents, and exposes itself as a localhost HTTP API
so Codex CLI and Claude Code can offload screen automation, local-Qwen, and
repetitive bash work instead of burning frontier tokens.

## Architecture

```
            ┌─── CLI ───┐    ┌─── HTTP API (8390) ───┐
            │  pi       │    │  Codex / Claude Code  │
            │  pi -p .. │    │  via use-pi skill     │
            └─────┬─────┘    └───────────┬───────────┘
                  │                      │
                  ▼                      ▼
              ┌──────────────────────────────┐
              │  classifier.ts (Qwen3.5-2B)  │  before_agent_start
              │  9 categories + /classify    │  hook
              └────────────────┬─────────────┘
                               │
              ┌────────────────┴────────────────┐
              ▼                                 ▼
   ┌──────────────────┐              ┌────────────────────┐
   │ pi-subagents     │              │  Pi extensions     │
   │ (Agent tool,     │              │  api-server.ts     │
   │ fork context,    │              │  macos-ui.ts (VLM) │
   │ worktree iso,    │              │  screen-tracker.ts │
   │ parallel)        │              │  safety.ts         │
   └────────┬─────────┘              │  memory.ts         │
            │                        └────────────────────┘
            ▼
   ~/.pi/agent/agents/*.md  (9 specialists; symlinked to ~/.pi/agents)
     pii_pipeline      tauri_deploy      frontend_ui
     backend_canister  screen_automation service_ops
     video_caption     domain_logic      code_review
```

## What's where

### Extensions (`~/.pi/agent/extensions/`)

| File                | Purpose                                          | Key tools / commands                                                                                            |
|---------------------|--------------------------------------------------|-----------------------------------------------------------------------------------------------------------------|
| `macos-ui.ts`       | 23 macOS UI tools (cliclick + peekaboo + VLM)    | `macos_screenshot`, `macos_click`, `macos_vlm_click_target`, `macos_drag`, `macos_hotkey`, `macos_clipboard_*` |
| `classifier.ts`     | Routes prompts into 9 work categories            | `before_agent_start` hook, `/classify` command                                                                  |
| `screen-tracker.ts` | Background screen capture + diff (default OFF)   | `macos_screen_history`, `macos_wait_for_screen_change`, `macos_screen_diff`                                     |
| `api-server.ts`     | HTTP server on `127.0.0.1:8390`, bearer auth     | `/v1/health`, `/v1/agents`, `/v1/prompt`, `/v1/screen/click`, `/v1/screen/describe`, `/v1/bash`, `/v1/sessions/{id}/steer` |
| `safety.ts`         | Blocks dangerous bash + destructive UI, loop guard | `tool_call` hook, `/safety` command                                                                             |
| `memory.ts`         | Bridges Claude Code memory into Pi sessions      | `pi_memory_save/recall/list/remove`, mirrors `~/.claude/projects/-Users-<your-username>/memory/`                            |

### Specialists (`~/.pi/agent/agents/`)

`~/.pi/agent/agents` is the path `@tintinweb/pi-subagents` actually loads.
On this machine it is a symlink to `~/.pi/agents` so the older location still
works.

| Agent              | What it owns                                                 |
|--------------------|--------------------------------------------------------------|
| `pii_pipeline`     | Pre-Redact NER trials, Ghost/Miss/Mislabel triage            |
| `tauri_deploy`     | Tauri 2 build / sign / DMG / notarize                        |
| `frontend_ui`      | React/Svelte/Plate/Radix/Tailwind UI work                    |
| `backend_canister` | ICP/DFX/Candid/Motoko/Rust canister work                     |
| `screen_automation`| macOS UI control via VLM (no bash, no write)                 |
| `service_ops`      | Local services (Qwen MLX, GroqTalk TTS, hotkeys)             |
| `video_caption`    | STT corrections, glossary, caption rendering                 |
| `domain_logic`     | Rservora booking engine + vitest unit tests                  |
| `code_review`      | Read-only review using `custom-review` + `simplify` skills   |

### Configs (`~/.pi/agent/`)

| File                  | Owner          |
|-----------------------|----------------|
| `settings.json`       | core pi        |
| `classifier.json`     | classifier.ts  |
| `safety.json`         | safety.ts      |
| `screen-tracker.json` | screen-tracker |
| `api-token.txt`       | api-server.ts (auto-generated 64-byte hex, mode 0600) |
| `memory/MEMORY.md`    | memory.ts (Pi-specific index)                         |

### Reference repos (`~/Desktop/pi-research/`)

`pi`, `pi-subagents`, `pi-intercom`, `pi-mcp-adapter`, `anthropic-quickstarts`.
Client bridges + use-pi examples in `clients/`.

### Backup

`~/.pi.bak.20260516-092959/` — snapshot taken before the refactor.

## How to use

### Interactive

```bash
pi
```

### One-shot

```bash
pi -p "describe what's on screen"
```

### Via HTTP API (Codex / Claude Code / curl)

```bash
TOKEN=$(cat ~/.pi/agent/api-token.txt)
curl -H "Authorization: Bearer $TOKEN" \
     http://127.0.0.1:8390/v1/prompt \
     -d '{"prompt":"summarize ~/notes.md"}'
```

Wrapper clients: `~/Desktop/pi-research/clients/pi-client.{py,ts}`.
Claude Code auto-loads `~/.claude/skills/use-pi/SKILL.md`.

### Dispatch a specialist (from inside pi)

```
/run code_review "review the last commit"
/run screen_automation "open Safari and go to icloud.com"
/run pii_pipeline "rerun GT trial on the latest model"
```

Slash overrides also auto-route via classifier:
`/screen`, `/redact`, `/deploy`, `/review`, `/canister`, `/caption`.

## How to add a new specialist agent

1. Pick a kebab-case `name` (e.g. `data_viz`).
2. Create `~/.pi/agent/agents/<name>.md` with frontmatter:
   ```yaml
   ---
   name: data_viz
   description: One-line description used by the classifier and Agent tool dispatch.
   model: qwen36/Qwen3.6-35B-A3B-4bit
   thinking: medium
   tools: read, write, edit, bash, grep, find, ls
   inherit_context: false
   isolation: worktree
   ---
   System prompt body. Reference preloaded skills with `skills: skill_name`.
   ```
3. Add the `name` to `categories` in `~/.pi/agent/classifier.json`.
4. Optionally add a `/<name>` shortcut to `override_patterns` in the same file.
5. Restart `pi`. Verify with `/run data_viz "ping"`.

## How to disable an extension

Two options:

1. Rename the file: `mv ~/.pi/agent/extensions/screen-tracker.ts ~/.pi/agent/extensions/screen-tracker.ts.disabled`.
2. Or set `enabled: false` in the extension's config JSON
   (`classifier.json`, `safety.json`, `screen-tracker.json`). The api-server
   doesn't have an enabled flag — disable by renaming.

Restart `pi` after either change.

## Troubleshooting

| Symptom                                          | Diagnosis / fix                                                                                          |
|--------------------------------------------------|----------------------------------------------------------------------------------------------------------|
| VLM hangs or returns gibberish                   | Local Qwen MLX server on `:8080` may be wedged. `curl http://127.0.0.1:8080/v1/models`; restart if dead. |
| `macos_click` silently no-ops                    | Terminal lacks Accessibility. System Settings → Privacy & Security → Accessibility → allow Terminal.     |
| `Address already in use` on `:8390`              | Another pi process holds the port. `lsof -i :8390`; `kill` the stale PID; restart pi.                    |
| `/v1/health` returns 401                         | Sending wrong token. `cat ~/.pi/agent/api-token.txt`. Health is unauthed — 401 means hitting wrong path. |
| Classifier always returns `other`                | Qwen3.5-2B at `:8080/v1` not loaded. Check the model is in `enabledModels` in `settings.json`.           |
| Pi memory missing Claude Code context            | memory.ts reads `~/.claude/projects/-Users-<your-username>/memory/`. Check `MEMORY.md` exists and is readable.       |
| Loop guard blocks legitimate retry               | Raise `loop_threshold` in `safety.json`; or `/safety unblock <tool>` to allowlist one call.              |

### Future: auto-start the API server

Not yet wired up. After the API has proven stable across a few sessions,
add a `launchctl` plist at `~/Library/LaunchAgents/com.<you>.pi-agent.plist`
that runs `pi --serve` on login. Holding off until token + recursion-depth
behavior is battle-tested.
