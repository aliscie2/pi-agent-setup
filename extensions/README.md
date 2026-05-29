# Pi Extensions Catalog

Six extensions live in this directory. All are TypeScript modules loaded by
`pi` at startup. Each registers tools, slash commands, or lifecycle hooks
against the pi extension API.

## `macos-ui.ts`

Full macOS UI control via cliclick + peekaboo + local Qwen3.6 VLM.

- **Config**: none (constants in file; VLM endpoint = `127.0.0.1:8080/v1`)
- **Hooks**: `session_start` (probes Accessibility + warns if denied)
- **Tools (23)**:
  - Discovery: `macos_apps`, `macos_activate`, `macos_window_list`, `macos_describe_frontmost`
  - Launch: `macos_app_launch_with_args`, `macos_finder_reveal`
  - Capture: `macos_screenshot`, `macos_screenshot_window_id`
  - Input: `macos_type_text`, `macos_press_key`, `macos_hotkey`, `macos_click`, `macos_click_button`, `macos_drag`, `macos_scroll`, `macos_dialog_dismiss`
  - VLM: `macos_vlm_click_target` (Qwen describes screen, returns coords, clicker hits them)
  - Clipboard / OS: `macos_clipboard_read`, `macos_clipboard_write`, `macos_notification_send`
- **Key flag**: image coords are 1:1 with screen points (per `reference_preredact_ui_automation` memory). Pass image paths as `file://` URLs to the VLM.
- **Unit tests**: `macos-ui.test.ts` covers `screenPointFromImageCoordinate`, `extractFirstJson`, `compactText`.

## `classifier.ts`

Routes every user prompt to one of 9 specialist categories using Qwen3.5-2B.

- **Config**: `classifier.json` (`enabled`, `model`, `threshold`, `auto_dispatch`, `timeout_ms`, `max_tokens`, `categories`, `override_patterns`)
- **Hooks**:
  - `subagents:ready` / `subagents:shutdown` (track pi-subagents availability)
  - `session_start` (logs classifier readiness)
  - `before_agent_start` (classifies user message; if `auto_dispatch` and confidence > threshold, dispatches to the matched subagent)
- **Command**: `/classify <prompt>` — manual classification + reason
- **Key flag**: `auto_dispatch` is **false** by default. Classifier injects a hint into the system prompt rather than hard-routing.

## `screen-tracker.ts`

Background screen capture loop with history + diff.

- **Config**: `screen-tracker.json` (`enabled` default **false**, `interval_ms`, `max_frames`, `sensitive_apps`, `history_dir`)
- **Hooks**: `session_start` (starts loop if enabled), `session_shutdown` (stops loop)
- **Tools**:
  - `macos_screen_history(seconds_back)` — recent frames + diff summary
  - `macos_wait_for_screen_change(timeout_seconds)` — blocks until screen meaningfully changes
  - `macos_screen_diff(t1, t2)` — VLM-described diff between two timestamps
  - `macos_screen_tracker_status`, `macos_screen_tracker_toggle`
- **Key flag**: auto-pauses while any `sensitive_apps` entry (1Password, Bitwarden, Keychain Access, System Settings) is frontmost.

## `api-server.ts`

HTTP server on `127.0.0.1:8390` exposing Pi to Codex / Claude Code / curl.

- **Config**: default port 8390 (`PI_API_PORT` override); bearer token at `~/.pi/agent/api-token.txt` (auto-generated 64-byte hex on first run, mode 0600); agents read from `~/.pi/agent/agents`
- **Hooks**: `session_start` (starts HTTP listener + spawns `pi --mode rpc` for streaming), `session_shutdown` (cleanup)
- **Tools** (in-pi management):
  - `pi_api_status` — port / token / open sessions
  - `pi_api_token_rotate` — regenerate the token
- **Endpoints**:
  - `GET  /v1/health` (no auth)
  - `GET  /v1/agents` (list specialists)
  - `POST /v1/prompt` `{prompt, agent?, system_prompt?, model?, stream?}`
  - `POST /v1/screen/click` `{target, app?, dryRun?}`
  - `POST /v1/screen/describe` `{prompt?, scope?}`
  - `POST /v1/bash` `{command, timeout_ms?}` (runs through safety hook)
  - `POST /v1/sessions/{id}/steer` `{message}` (mid-stream steering)
- **Key flag**: `X-Pi-Recursive-Depth` header prevents Pi → API → Pi recursion loops.

## `safety.ts`

Blocks dangerous bash patterns + destructive UI actions; loop guard.

- **Config**: `safety.json` (`enabled`, `block_patterns`, `destructive_words`, `ui_intercept_tools`, `screenshot_describe_tool`, `destructive_dialog_window_ms`, `loop_threshold`, `loop_window_ms`, `log_path`, `allow_overrides`)
- **Hooks**:
  - `session_start` (logs status)
  - `input` (records prompts for loop detection)
  - `tool_call` (intercepts bash + UI; blocks matches; enforces loop guard)
  - `tool_result` (records outcomes for loop guard)
- **Command**: `/safety` — list blocks, allow overrides, show recent log
- **Key flag**: bash blocklist covers `rm -rf`, `git push --force`, `sudo`, `chmod 777`, `dd if=`, `curl|bash`, fork bombs, launchctl unloads on system plists, raw access to `~/Library/Mail|Messages|TCC`. UI intercept fires on dialogs containing `Delete`, `Erase`, `Move to Trash`, `Empty Trash`, `Wipe`, `Format` unless a `dryRun` describe ran in the last 2 seconds.

## `memory.ts`

Bridges Claude Code's memory system into Pi sessions.

- **Config**: none (paths hard-coded)
- **Paths**:
  - Pi memory: `~/.pi/agent/memory/` (writable, Pi-owned)
  - Claude Code mirror: `~/.claude/projects/-Users-<your-username>/memory/` (read-only)
- **Hooks**:
  - `session_start` (loads both indexes into the system prompt)
  - `before_agent_start` (re-injects memory on subagent dispatch)
- **Tools**:
  - `pi_memory_save({type, name, description, content})` — writes `~/.pi/agent/memory/<name>.md` + updates `MEMORY.md` index
  - `pi_memory_recall(query)` — grep + Qwen rerank over Pi + Claude Code memory
  - `pi_memory_list` — all entries with one-line hooks
  - `pi_memory_remove(name)` — delete a Pi-owned entry
- **Key flag**: Claude Code memory is read-only from Pi's side. Saves always go to `~/.pi/agent/memory/`.
