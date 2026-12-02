# Spike: answering a Claude Code session maître did not start

Date: 02-12-2026. Linux, Claude Code 2.1.333 (run by full path, `~/.local/share/claude/versions/2.1.333`), Claude desktop app 6.28899.6 (package installed, only its bundle read), tmux 3.4, subscription login. Throwaway sessions on `--model haiku`.

The question: the lounge already sees every running session (registry `~/.claude/sessions/<pid>.json` plus the transcript tail, see the adoption spike of 01-12-2026). Can it also **answer** them (a permission, a question, a follow-up message) without the user switching windows, and can it **open** a session in the desktop app or a terminal?

Tags: **measured** (run here), **docs** (official docs at code.claude.com, fetched 02-12-2026, copies in `raw/docs/` and `raw/hooks-doc.md`), **binary** (strings and minified code of the 2.1.333 binary or the desktop app bundle, not documentation, may change any release).

## Setup and isolation

- A throwaway plugin `lounge-spike` (`raw/plugin-lounge-spike/`), loaded **only** with `--plugin-dir <temp>`. Nothing was installed into `~/.claude`. Its one script logs every hook input to `raw/hooks-<run>.jsonl` and, when a control file is armed, blocks until an answer file appears (the "lounge click"), then prints a decision.
- Terminal sessions ("TUI"): `claude` in a private tmux server (socket in the temp dir), started under `env -i` (only `HOME`, `PATH`, `TERM`, `LANG`, `DISABLE_AUTOUPDATER=1` and two spike variables), so no `CLAUDE_*`/`CLAUDECODE`/`ANTHROPIC_*` variable reached them. `--setting-sources project,local` (the user's own hooks and plugins off), `--permission-mode default` (shown as "manual mode").
- Desktop-like session ("stream-json"): a Python driver (`raw/scripts/q2driver.py`) runs `claude --output-format stream-json --input-format stream-json --verbose --permission-prompt-tool=stdio --setting-sources=user,project,local --permission-mode default --model haiku --plugin-dir <temp>` over pipes, sends `initialize`, user messages and `control_response`s, and logs every line with a timestamp (`raw/q2-stdio.jsonl`). Same flag shape as the app's children, minus `--settings`, `--include-partial-messages`, `--replay-user-messages`, `--resume` and `CLAUDE_CODE_ENTRYPOINT=claude-desktop`. It is a simulation: the real app was not driven.
- All throwaway sessions ran in one temp folder; its trust was answered once in the TUI.
- Messaging-socket tests only on sockets of sessions this spike started. No real session's socket, pid or transcript was touched. Kills by pid only. Scripts used: `raw/scripts/`.
- One planned run (a receiver in `bypassPermissions` mode) was refused by the harness running the spike and not done; that case is docs-only below.
- Sample sizes are small; each finding gives its `n`.

## TL;DR

1. **A plugin `PermissionRequest` hook can answer a permission prompt from outside the window.** (measured, TUI n=4 decisions: 3 allow, 1 deny; docs) The hook may block for as long as its `timeout` (default 600 s, docs) while the normal dialog **is on screen at the same time**; the terminal user can still answer. When the hook prints `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}` (or `"deny"` with `message`), the dialog closes and the transcript says "Allowed by PermissionRequest hook" / "Denied by PermissionRequest hook". The registry shows `waiting` / `permission prompt` meanwhile.
2. **First answer wins; the loser is not told.** (measured, TUI n=1, stream-json n=1) If the user answers in the terminal (or the app's host answers) first, the hook process **keeps running** and its later decision is silently ignored. The lounge must withdraw its card itself, e.g. on `PostToolUse` for that tool, or when the registry leaves `waiting`. A hook that hits its timeout is killed (SIGTERM 6.05 s after start with `timeout: 5`, n=1) and the dialog simply stays.
3. **Questions (`AskUserQuestion`) are answerable the same way, through `PermissionRequest` with `updatedInput.answers`.** (measured TUI n=1, stream-json n=1; docs) `AskUserQuestion` goes through `PermissionRequest`; echo `questions` back and add `answers: {"<question text>": "<option label>"}`. The dialog is visible in the terminal while the hook waits, the registry says `waiting` / `input needed`. A blocking **`PreToolUse`** hook also works (documented mechanism, n=1), but it **hides** the question: the terminal shows only "running PreToolUse hook" and the registry stays `busy`. Prefer `PermissionRequest`.
4. **Desktop shape: the hook races the host, it does not override it.** (measured on the simulation, n=3; docs) With `--permission-prompt-tool=stdio`, Claude Code sends the host a `can_use_tool` control request 0.10–0.41 s **before** the hook starts (n=3). If the hook decides first, the tool runs and Claude Code sends the host `control_cancel_request` for that request (n=2: Bash, AskUserQuestion). If the host answers first, the tool runs and the hook's late answer is ignored (n=1). The docs say the same: "the hooks run alongside your host, and whichever decides first applies". Whether the **app's UI** removes its prompt on that cancel is real-app only.
5. **A follow-up message can be delivered to a live session through its inbox socket, but it arrives as a message from "another Claude session", not as the user.** (measured TUI n=4 posts, stream-json n=1; docs, feature "cross-session messaging") Any process of the same OS user can connect to `messagingSocketPath` (a `0600` Unix socket in a `0700` folder) and write one JSON line `{"type":"user","message":{"role":"user","content":"…"}}`; no auth line is needed on Linux. Idle: a new turn starts. Busy: it is read after the current tool. While a dialog is open: it is queued and the dialog is untouched. Claude is told the text came from a peer, it **cannot approve** anything, and slash commands in it do not run (docs). For posts to an idle session the transcript records `origin: {kind:"peer", from:"unknown", verifiedPeerPid…}` (`raw/e5-transcript-peer-lines.jsonl`).
6. **Follow-ups are blocked or held in some sessions** (docs only): `crossSessionInbound: "refuse"` or `"hold"`; a receiver in `bypassPermissions` mode holds unverified messages for approval, and the desktop app cannot show that dialog, so a held message expires after `dialogExpiry` (5 min default). Docs say a message from the session's **own child process** is verified and delivered even then. Here a child post looked the same as an outside one in the transcript (`origin.kind: "peer"`, `from: "unknown"`, n=1), so whether a child relay really passes a hold is untested.
7. **Getting the hook into a session that is already running.** A **plugin** reaches only sessions started after its install or that ran `/reload-plugins` (docs). A hook written into a **settings file** is picked up by a running session: a `PermissionRequest` hook added to the folder's `.claude/settings.local.json` while a TUI session was idle fired on that session's next prompt, about 10 s after the write, and allowed the call (measured, n=1, `raw/w1-*`). Docs say the same file watcher covers settings files in general; `~/.claude/settings.json` itself was not tested (out of bounds for the spike). The inbox socket needs nothing installed (measured).
8. **`Notification` and `Stop` give the lounge what it needs, a bit late or after the fact.** (measured, n=1 each) `Stop` carries `last_assistant_message` (the last reply, measured identical to the screen) plus `background_tasks` and `session_crons`. `Notification` `permission_prompt` fired 6.2 s after the dialog and also for a question ("Claude needs your permission"); `idle_prompt` fired 60.2 s after the turn ended ("Claude is waiting for your input"). `PermissionRequest` is the immediate signal.
9. **Opening a session in the desktop app has a CLI, but not for this case on Linux.** (docs; binary) `claude --desktop --resume <session-id>` is documented for macOS and x64 Windows only. On Linux the 2.1.333 binary implements it anyway: it checks `xdg-mime query default x-scheme-handler/claude` (no app version check on Linux) and runs `xdg-open claude://resume?session=<id>`, and it refuses a session that is still running elsewhere. The installed app bundle shows no handler for that `resume` link: its URL-host list is `hotkey, login, claude.ai, preview, cowork, code, debug-handoff, sable-otter`; `resume` appears only as an in-app route name. The app's bundle routes `claude://code/continue?session=last|local_<id>` and `claude://code/needs-input?session=local_<id>`, which take the **app's own** `local_…` id, not the CLI session id the registry has. No URL was opened. Focusing an app session the app already runs: not verified.
10. **"Open in terminal" has no Claude Code mechanism.** (docs: none found; herdr help text) herdr has `herdr tab focus` ("Focus a tab"; `pane focus` only moves to a neighbour); not run, and whether it raises the terminal window is not checked. tmux: `select-window`/`select-pane` on the pane named by `TMUX_PANE` (not checked). A plain terminal window: no way found. A session that runs in the app can be continued in a terminal with `claude --resume <id>` only after it stops there, else two Claudes share one conversation (adoption spike).

## 1. Plugin hooks as the channel

### 1a. Permission prompts (`PermissionRequest`)

Schema (docs, hooks reference, "PermissionRequest decision control"):

```json
{"hookSpecificOutput":{"hookEventName":"PermissionRequest",
  "decision":{"behavior":"allow"|"deny",
              "updatedInput":{…},          // allow only; needed for AskUserQuestion/ExitPlanMode
              "updatedPermissions":[…],    // allow only; e.g. add a rule, setMode
              "message":"…",               // deny only; shown to Claude
              "interrupt":true}}}          // deny only; stops Claude
```

Exit code 2 is **not** a decision on this event (docs). Input: `tool_name`, `tool_input`, `permission_suggestions`, common fields (`session_id`, `transcript_path`, `cwd`, `permission_mode`), no `tool_use_id` (docs, confirmed in the logged inputs).

Measured, TUI, default mode, `touch <file>` (`raw/hooks-e1.jsonl`, `raw/e1-pane-final.txt`):

| Case | n | What happened |
|---|---|---|
| hook waits, then allow | 3 | `PreToolUse` → `PermissionRequest` 0.36–1.6 s later → dialog on screen with all 4 options while the hook waits (15.6 s in the first run) → hook prints allow → dialog gone at the next screen capture, tool runs, "Allowed by PermissionRequest hook" |
| hook waits, then deny | 1 | tool not run, "Denied by PermissionRequest hook", Claude sees the `message`; `PermissionDenied` did not fire |
| user answers in the terminal first | 1 | tool runs; the hook process is **not** killed; its decision 12 s later changes nothing |
| hook times out (`timeout: 5`) | 1 | hook gets SIGTERM at 6.05 s, the dialog stays, the user decides |

Registry during the dialog: `status: "waiting"`, `waitingFor: "permission prompt"` (measured). `Notification`/`permission_prompt` came 6.2 s after the dialog appeared.

Timeouts (docs): `timeout` per hook, default 600 s for `command` hooks; no documented maximum. A timed-out hook's output is discarded.

What the lounge must handle:
- Withdraw the card when the prompt is answered elsewhere: `PostToolUse` for that tool, the registry leaving `waiting`, or the hook's own parent gone. There is no `tool_use_id` on `PermissionRequest`; correlate it with the `PreToolUse` that came just before (same `tool_input`, and it has `tool_use_id`). Parallel prompts in one session were not exercised.
- Keep the hook's wait shorter than its `timeout`, and exit cleanly on SIGTERM.
- `updatedPermissions` can write rules to the user's settings (`destination: userSettings`); the lounge should send only `session` destinations, if any.

### 1b. Questions (`AskUserQuestion`)

Docs ("Tools that require user interaction"): return `allow` **with** `updatedInput` that echoes `questions` and adds `answers` (question text → option label, multi-select joined by commas); `allow` alone is not enough. Documented for `PreToolUse`; the `PermissionRequest` table says `updatedInput` is needed for `AskUserQuestion` too.

| Path | n | Terminal while the hook waits | Registry | Result |
|---|---|---|---|---|
| `PreToolUse` allow + `answers` | 1 | no question, only "running PreToolUse hook" | `busy` | "Pick a color → Blue", tool result has `answers` |
| `PermissionRequest` allow + `answers` | 1 TUI, 1 stream-json | question dialog with options 1–4 | `waiting` / `input needed` | "Pick a fruit → Pear", "Allowed by PermissionRequest hook" |

Killing a waiting `PreToolUse` hook (SIGTERM, exit 0, no output) let the call go on to the normal dialog (n=1). `deny` with a reason is also possible on both events, but then Claude gets a refusal, not an answer.

Use `PermissionRequest`: the user can still answer at the keyboard, the registry state stays truthful, and the same code serves permissions and questions. Free-text answers ("Type something") are a string in `answers` (docs say label; free text not tested).

### 1c. `Notification` and `Stop`

| Event | Fields (measured) | Use for the lounge |
|---|---|---|
| `Stop` | `last_assistant_message`, `background_tasks`, `session_crons`, `stop_hook_active`, `permission_mode`, `effort` | last reply right at the end of the turn (docs: better than the transcript, which may lag) |
| `Notification` `permission_prompt` | `message: "Claude needs your permission"` | late (≈6 s, deferred by keystrokes in a TUI) and the same text for a question |
| `Notification` `idle_prompt` | `message: "Claude is waiting for your input"` | 60 s after the turn; one per idle period |
| `PermissionRequest` | tool + input | the immediate "needs you" signal, with what to show |

`SessionStart` input has `model` and `source` (measured), which the registry lacks. `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` are in every hook's environment (measured), so a hook can hand the lounge the session's socket.

## 2. Desktop app parity (simulation)

Run `raw/q2-stdio.jsonl` + `raw/hooks-q2.jsonl`, `--setting-sources=user,project,local` (so the user's own hooks also ran; several of their `SessionStart` hooks exited non-zero under the stripped `PATH`, unrelated). Registry `entrypoint: "sdk-cli"` (the app sets `claude-desktop`).

Timeline, seconds from start:

| Step | Events |
|---|---|
| A, hook first | 8.30 `PreToolUse` · 8.51 stdout `control_request can_use_tool` (Bash) · 8.61 `PermissionRequest` hook starts · 12.64 hook allow · 12.67 stdout `control_cancel_request` (same `request_id`) · 12.94 tool ran |
| B, host first | 17.53 `can_use_tool` · 17.92 hook starts · 19.54 driver `control_response` allow · 19.84 tool ran · 24.79 hook's late deny: nothing on stdout, file exists |
| C, question via hook | 32.08 `can_use_tool` (AskUserQuestion) · 32.49 hook starts · 37.05 hook answers "Apple" · 37.14 `control_cancel_request` · tool result "Pick a fruit"="Apple" |
| D, socket post | post at 40.50, right after the result (the registry still read `busy` at 40.14) · new turn, reply "PLUM" at 42.62 |

So in the app's shape: plugin hooks fire (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop` seen; no `Notification` fired in this run), the host is always asked too, and whoever answers first wins. The hook does not take precedence, and does not stop the app from showing its own prompt.

Only the real app can show:
- whether the app's prompt card disappears when it receives `control_cancel_request` (the CLI side sends it, measured);
- what the app shows for a tool the hook allowed or a question the hook answered;
- whether the app's own `--settings` disables plugins or hooks (`disableAllHooks`, managed policy) for its children;
- the app's `permission_prompt` notification timing (docs: 6 s, not deferred by typing, skipped if a hook answers first);
- a held peer message in an app session (`bypassPermissions`), which docs say the app cannot show.

## 3. Sending a follow-up message to a live session

Documented feature: **cross-session messaging** (docs page "Message your other Claude Code sessions", Claude Code ≥ 2.1.224 on Linux; tools `ListAgents` / `SendMessage`, `/peers`). The registry's `messagingSocketPath` is the session's **inbox socket**; `peerProtocol: 1`, `peerFeatures: ["notify_idle","reply_across_default_dirs","artifact_yield"]` (measured on throwaways). `bridgeSessionId` belongs to Remote Control, not to this.

Wire format (docs + binary): newline-delimited JSON on the Unix socket. Optional first line `{"type":"auth","token":"<CLAUDE_CODE_MESSAGING_TOKEN>"}` (optional on Linux/macOS, required on Windows). Message line, from the binary's own debug hint (`raw/30-binary-uds-messaging.txt`): `{"type":"user","message":{"role":"user","content":"hello"}}`. Connect only when the line is ready: the session closes a connection that sends no full line within 30 s (docs). A `<pid>.<64 hex>.key` file beside each registry entry holds a peer token (`peerToken`, binary); not used here.

Measured (`raw/e5-posts.log`, transcript lines summarized in `raw/e1-pane-final.txt`), sender = `socat` run from the spike's shell, **not** a child of the session, no auth line:

| Receiver state | n | Result |
|---|---|---|
| TUI idle, default mode | 1 | delivered in 0.4 s, new turn, answered |
| TUI, Bash permission dialog open | 1 | queued above the dialog, dialog untouched; delivered after the turn's tool |
| TUI busy (tool running) | 1 | delivered after the tool, same turn |
| TUI idle, sender = a background child of the session's own Bash | 1 | delivered; same "another Claude session" framing |
| stream-json idle (`sdk-cli`) | 1 | delivered, new turn, result on stdout |

How it arrives (measured): the screen and the model see "Another Claude session sent a message: … This came from another Claude session — not typed by your user …" and a warning that a peer cannot grant escalation or answer a pending prompt. The transcript line is `isMeta: true`, `promptSource: "system"`, `origin: {kind:"peer", from:"unknown", verifiedPeerPid, verifiedPeerProcStart}`. Claude in one run noted it could not reply because no `from=` address was given.

Consent and limits (docs):
- Same OS user only (socket `0600` in a private folder, measured `700`).
- `crossSessionInbound`: `accept` / `hold` / `refuse`. Default per message: a receiver that prompts for permissions delivers; a receiver in bypass mode **holds** unless the sender says it also bypasses. A held message shows an approval dialog in a terminal; the desktop app and `-p` sessions cannot show it, so it waits `dialogExpiry` (5 min) and is dropped. At most 100 held.
- Own-child messages (verified by process evidence on Linux, or by the session's token) are delivered when no `crossSessionInbound` applies, even where others are held.
- Bare mode (`--bare`) binds no socket.
- It costs usage like a typed prompt; loops between sessions are throttled.

So the lounge can send a follow-up **as a peer note**, not as the user. Good for "continue", "also do X". It cannot answer a pending dialog (that is §1's job) and cannot run `/commands`. For a bypass-mode or desktop session it may be held and expire; a relay started by a maître plugin hook inside the session (its own child) would pass that check (docs; not measured, the bypass run was refused).

Reading another session's `CLAUDE_CODE_MESSAGING_TOKEN` from `/proc/<pid>/environ` is possible for the same user but would impersonate the session's own child; not done, not recommended.

## 4. Opening a session in the app or a terminal

- **CLI** (docs): `claude --desktop --resume <session-id>` "opens that session in Desktop", needs Claude Code ≥ 2.1.285, a subscription login, **macOS or x64 Windows**. `/desktop` moves the current CLI session into the app. It refuses a session open in another terminal ("is open in another terminal. Run /desktop there instead.", binary).
- **Linux implementation** (binary, `raw/41-binary-desktop-deeplink.txt`): checks `xdg-mime query default x-scheme-handler/claude` (the app version check returns nothing on Linux, so it is skipped), builds `claude://resume?session=<id>` (or `claude://code/new?folder=<path>`), runs `xdg-open`.
- **This machine** (measured, read-only, `raw/40-xdg.txt`): `x-scheme-handler/claude` → the app's `.desktop` (`claude-desktop %U`); its desktop actions use `claude://code/new`, `claude://code/continue?session=last`, `claude://code/needs-input`. `x-scheme-handler/claude-cli` → `claude --handle-uri %u` (the CLI's own handler, registered automatically; routes not documented, not explored further).
- **App routes** (app bundle, `raw/44-…`, `raw/46-…`): `code/continue?session=` accepts `last` or `local_<id>`; `code/needs-input?session=` accepts `local_<id>` and opens the first waiting session if none matches; `resume` exists only as an in-app route name, not as a URL host the handler accepts (no evidence the installed app handles the CLI's `claude://resume` link). App sessions are keyed by `local_…` ids; how they map to the CLI session id in the registry was not found.
- **Not done:** no URL opened, no `--desktop` run. Opening `claude://resume?session=<throwaway>` would add a session to the user's app; and the docs do not cover Linux.
- **Terminal:** Claude Code has nothing to focus a terminal window. herdr: maître already addresses panes by id (`HERDR_PANE_ID` from `/proc`, adoption spike); `herdr tab focus` exists (`raw/52-herdr-tab-help.txt`), not run. tmux: the registry carries a `tmux` field (binary: `#{session_name}:#{window_id}.#{pane_id}`; its value was not checked here). Plain terminal: none.

## Host × action

| Host | See state | Answer permission | Answer question | Send follow-up | Open it |
|---|---|---|---|---|---|
| **Terminal** (measured in tmux) | **works**: registry + transcript; with the plugin, hooks | **works** with the plugin loaded: `PermissionRequest` decision; dialog stays usable; first answer wins | **works** with the plugin: `PermissionRequest` + `updatedInput.answers` | **partial**: inbox socket, arrives as a peer note; held in bypass mode (docs) | **not checked** for tmux (`select-pane` by `TMUX_PANE`); plain window: **no** |
| **herdr** (not run; same CLI, inferred) | **works**, plus herdr status | **works** as terminal; or type keys through herdr | **works** as terminal; or herdr keys | **partial** as terminal; or type a real prompt through herdr keys | **probably**: `herdr tab focus` (help text only, not run) |
| **Desktop app** (simulation only) | **works**: registry + transcript (+ hooks if the app's children load user plugins, `--setting-sources=user,…`) | **partial**: hook races the app; CLI sends the app a cancel; app UI not verified | **partial**: same race, measured in simulation | **partial**: delivered in simulation; held and expiring if bypass mode (docs) | **partial/no**: `--desktop --resume` documented macOS/Windows only, refuses live sessions; app deep links need the app's own id |

"With the plugin" for a session maître did not start means: a plugin installed in user scope **before** the session started, or `/reload-plugins` typed in it (docs); or a hook entry in a settings file the session reads, which a running session picks up (measured for `.claude/settings.local.json`, n=1). Without either, only the socket and (herdr) keys remain.

## Not verified in the real desktop app

- Whether the app removes its prompt or question card on `control_cancel_request` after a hook answered, and what it shows instead.
- Whether the app's own `--settings`, policy or `--setting-sources` let a user-scope plugin's hooks run in its children (the flags say user settings are read).
- A peer message into an app session in default mode and in bypass mode (held, no dialog).
- `claude://resume?session=<cli-id>`, `claude://code/continue?session=…` and `claude://code/needs-input?session=…` on Linux: whether they focus an already open session, import a CLI one, or start a second Claude on it.
- How the app's `local_…` id relates to the CLI session id.
- The app's `permission_prompt` notification timing.

## Recommendation (spike level)

1. Ship a maître plugin with a `PermissionRequest` hook (matcher `*`) that hands `tool_name`/`tool_input`, `session_id` and `CLAUDE_CODE_MESSAGING_SOCKET` to maître and waits for the lounge, with a wait shorter than its `timeout`. Answer permissions with `decision.behavior`; answer questions with `updatedInput.answers`. Never send `updatedPermissions` to user/project settings.
2. Treat every lounge card as a race: close it on `PostToolUse`, on the registry leaving `waiting`, or when the hook exits.
3. Use `Stop.last_assistant_message` for the last reply; keep the registry/transcript reader for sessions without the plugin.
4. Follow-ups: post to the inbox socket and label them in the UI as "sent as a note from the lounge" (Claude sees a peer, not the user). For bypass-mode or app sessions, expect holds. A relay spawned by the plugin inside the session might pass that check (docs on own-child messages), but it would route around a consent control the user chose, so it is an owner decision, and it is untested.
5. Installing the plugin is a user action with consent (`claude plugin install`, user scope), and it only reaches sessions started afterwards or reloaded. A hook in user settings would reach running sessions too (measured for local settings), but editing the user's settings is a bigger ask.
6. "Open in app": offer it only where documented (macOS/Windows `claude --desktop --resume`), and only for a session that is not running; on Linux, hide it until verified in the real app. "Open in terminal": herdr pane focus; otherwise `claude --resume <id>` in a new terminal for a stopped session.

## Not exercised

- A receiver in `bypassPermissions` mode (the run was refused), and so a held peer message and its approval dialog.
- A run inside herdr (herdr rows are inferred from tmux; the hooks and the socket do not depend on the host).
- A real user-scope plugin install, `/reload-plugins`, and a hook in `~/.claude/settings.json`.
- Free-text answers ("Type something"), multi-select, and several questions in one `AskUserQuestion`.
- Two prompts at once in one session (parallel tool calls), `ExitPlanMode`, MCP elicitations.
- The posts made mid-turn and during a dialog are not stored as separate peer `user` lines in the transcript; how they are stored was not inspected.
- Claude Code 2.1.334, now the default on the test machine.
- The real desktop app (list above), `claude --desktop` on any platform, any `claude://` URL.

## Cleanup and leftovers

- The spike was interrupted by a restart of the session that ran it. Afterwards no spike process or registry file remained (checked by pid), but one throwaway's inbox socket file was left in `/tmp/cc-socks/` and was removed (its pid was gone). The later watcher run ended with `/exit`; the tmux server then exited on its own.
- `~/.local/bin/claude` pointed to **2.1.334 before the spike started** (that version's file is dated 7 minutes before the spike's first command). The spike ran the 2.1.333 binary by full path and did not touch the link.
- `~/.claude/settings.json` mtime changed during the spike: 10:09:22 at the start, 10:36:43 at the end. No spike command wrote to it. The stream-json run, which loaded user settings, ran 10:35:38–10:36:24; a backup copy named for another setup task appeared beside the file at 10:35:54. Cause not proven; reading the file was not permitted.
- Written by Claude Code itself: transcripts for the 4 throwaway sessions under `~/.claude/projects/` (folder named after the temp path), the folder-trust answer for the temp folder in `~/.claude.json`, its caches and counters.
- Whatever the user's own hooks and plugins wrote while the stream-json run loaded user settings (not inspected).
- `raw/` is **not** public-safe: it has home paths, session ids and the user's command list (in `q2-stdio.jsonl`). Only this document is.
- Files the throwaway sessions created stayed in the temp folder.
