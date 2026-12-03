# Spike: a follow-up that arrives as the user's own message

Date: 03-12-2026. Linux, Claude Code 2.1.334, tmux 3.4, herdr (installed build), subscription login. Throwaway sessions on `--model haiku`.

The question: maître already delivers a follow-up through the session's inbox socket (`messagingSocketPath`), but Claude Code labels it as a message from another session, so it can never count as the user's consent (answering-any-session spike, 02-12-2026, finding 5). Can maître make the text arrive **as the user's own typing**? First through Remote Control / the bridge (`bridgeSessionId` in the registry), then through the terminal (tmux, herdr).

Tags: **measured** (run here), **docs** (code.claude.com, fetched 03-12-2026: `remote-control`, `cross-session-messaging`, `channels`), **binary** (strings of the 2.1.334 binary, not documentation, may change any release).

## Setup and isolation

- One throwaway folder `$XDG_RUNTIME_DIR/maitre-fu-<rand>/` holding the cwd (`work/`), a hook-logging plugin loaded only with `--plugin-dir` (logs `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `Notification`, `Stop` to a jsonl), and the private tmux socket.
- `claude` started under `env -i` (`HOME`, `USER`, `PATH`, `TERM`, `LANG`, `XDG_RUNTIME_DIR`, `DISABLE_AUTOUPDATER=1`), `--model haiku --setting-sources project,local --permission-mode default --plugin-dir <temp>`. So **none of the owner's settings files applied** (no vim mode, no custom keybindings, no hooks); see "Caveats". Account-level connectors still loaded (the `@` typeahead listed one).
- tmux: `tmux -S <temp>/t new-session -d`. herdr: a throwaway session `maitre-verify-<rand>` with its server started under `env -i` (recipe from the hooks-and-herdr spike), deleted at the end.
- Folder trust was accepted once in the tmux run.
- Only the throwaway sessions were messaged or read (their own transcripts included). The owner's sessions were looked at only as registry key names, `status`, and `ss -xlpn`/`ss -tlpn` listings; no connection to any of their sockets or ports. Kills by pid.
- No credential, token, `*.key` or cookie file was read. No call to claude.ai or the Anthropic API was made by hand (the throwaway `claude` used its normal login to run haiku). `/remote-control` was **not** run.
- Sample sizes are small; each finding gives its `n`.

## TL;DR

1. **Remote Control is not a local path. NO-GO.** (docs; measured; binary) The local session "makes outbound HTTPS requests only and never opens inbound ports"; it registers with the Anthropic API, polls for work, and every message from claude.ai or the phone comes through the Anthropic API over TLS (docs, Remote Control, "Security"). It needs a claude.ai sign-in (API keys unsupported). On the four bridged sessions found, the only Unix socket a session listens on is its inbox socket (measured, `ss -xlpn`). `bridgeSessionId` is just the cloud session id stored in the registry (binary: written by a setter next to `messagingSocketPath`). The only way to send "as the user" through it is to call the cloud with the user's account token, which is out of bounds for maître.
2. **The inbox socket cannot be talked into "user".** (measured n=1; binary) A socket post lands in the transcript as `origin: {kind:"peer", from:"unknown", verifiedPeerPid…}`, `promptSource: "system"`, `isMeta: true`, and Claude is told "Another Claude session sent a message … not typed by your user". The sender identity is the kernel's (`SO_PEERCRED`), "never from the payload" (binary). No supported field makes it `human`. Not attempted: forging an `origin` field (unsupported whatever the result).
3. **Channels are no better.** (docs) A channel event reaches the model as `<channel source="…">`, needs `--channels` at session start plus an allowlisted plugin, and is not the user's input either. Stream-json stdin is user input only for sessions maître spawns itself, not for sessions it adopts.
4. **The terminal path works, but only for sessions that live in a tmux or herdr pane.** All 8 sessions in the registry at the start of this spike were `claude-desktop` (6) or `sdk-cli` (2): none has a pane, so for today's sessions this path reaches **nothing**. For a session in a pane, text typed into the pane is the user's own message. (measured) Typed turns are recorded as `origin: {kind:"human"}`, `promptSource: "typed"` (or `"queued"` if typed while busy): tmux n=13 (12 typed, 1 queued), herdr n=7 (6 typed, 1 queued), every one of them. A typed slash command runs (`/rename` via tmux renamed the session; `/exit` via herdr exited it). **GO for tmux and herdr**, with the refusal rules below.
5. **`UserPromptSubmit` does not tell typed from peer.** (measured n=2) Both payloads carry the same keys and the raw `prompt`; only the transcript's `origin`/`promptSource` differ. The proof of delivery is the hook (exact text); the proof of "as the user" is the transcript line.
6. **Multi-line and argv.** (measured) The safest tmux command is `printf %s "$text" | tmux -S <sock> load-buffer -b <buf> - && tmux -S <sock> paste-buffer -r -d -b <buf> -t <pane>`, then `tmux -S <sock> send-keys -t <pane> Enter`: a 4-line text starting with `-` and ending in `;` arrived intact, inline, no wrapping (n=1). `send-keys -l '<text>'` breaks on argv: a leading `-` is parsed as a flag (`unknown flag -n`; `-l --` fixes it), and a trailing `;` is eaten as tmux's command separator (n=1 each). In tmux, `send-keys -l` with LF inserts a newline and does **not** submit (n=3, including an LF sent on its own); a literal **CR submits** (n=1 with `send-keys -l`, n=1 with `paste-buffer -r`: the text before the CR went out alone), so CR must be stripped or the send refused. A trailing `\` before Enter turns Enter into a newline (n=1). Bracketed paste (`paste-buffer -p`) is safe for CR, but from about 3 lines up Claude collapses it to `[Pasted text #1 +N lines]` and the model receives it wrapped in `<pasted_content id=…>` tags (n=2); 2 lines stay inline (n=1). herdr's `agent prompt` delivered multi-line text intact, with an embedded CR turned into a newline, no wrapping (n=2).
7. **A blocked session eats the text and Enter answers the dialog.** (measured n=1) With a permission dialog open, `send-keys -l 'Reply with exactly: blind'` then `Enter`: the letters vanished, Enter picked the highlighted option **"1. Yes"**, and the command ran. A digit in the text would pick that option directly.
8. **The registry flips to `waiting` together with the dialog.** (measured n=1, polled every 50 ms) Permission dialog on screen at 1.44 s, registry `status: "waiting"`, `waitingFor: "permission prompt"` at 1.44 s. Question: `waiting` / `input needed` (n=1). Busy: `busy` (n=2).
9. **A half-typed draft is invisible to every status.** (measured) Registry `idle`, herdr `agent_status: idle`. Text sent then is appended to the draft and both go out as one message: tmux `'…BS-test \nMAITRE-FOLLOWUP'` (n=1), herdr `'…HS-2HERDR-on-draft'` (n=1). Only the pane shows it.
10. **Leading `!` runs a shell command with no permission prompt.** (measured, tmux n=1, herdr n=1) `!echo BANG-$((6*7))` printed `BANG-42`; `UserPromptSubmit` did not fire for it.
11. **herdr has the right verbs.** `herdr agent prompt <pane> <text> [--wait]` types and submits, and refuses a blocked agent with `agent_blocked` before sending anything (measured n=1). It does **not** refuse a `working` agent: the text is queued (measured n=1). `herdr pane send-text` types without submitting. Leading `-` and trailing `;` were not tested through herdr. herdr did not recognise the agent when the versioned binary was run by full path (`agent_not_found`); started as `~/.local/bin/claude` (also with `~/.local/bin` added to `PATH`) it did. The process name is the likely cause, not isolated.

## 1. Remote Control and the bridge (Question 1)

What was checked:

- **Docs.** Remote Control page, "Security": outbound HTTPS only, no inbound ports, registers with the Anthropic API and polls, server routes messages between the client and the local session "over a streaming connection", all over the Anthropic API with short-lived scoped credentials. "Requirements": claude.ai subscription sign-in, API keys not supported. The cross-session messaging page says the same: messages to a session on another machine travel "through Anthropic servers, arriving over that machine's Remote Control connection"; same-machine messages use the inbox socket and are peer messages.
- **CLI.** `claude remote-control --help` offers `--name`, `--continue`, `--session-id`, `--spawn`, `--permission-mode`, `--settings`; nothing local to post into a session. `claude --remote-control [name]` starts a session with it. `claude attach <id>` opens a **background** (`--bg`) session in a terminal; it does not apply to sessions maître adopts.
- **Registry.** Bridged entries add only `bridgeSessionId` to the usual keys (`pid`, `sessionId`, `cwd`, `status`, `waitingFor`, `messagingSocketPath`, `peerProtocol`, `peerFeatures`, `entrypoint`, …). The binary's job schema also knows `bridgeOwnerAccountUuid`, `bridgeOwnerOrganizationUuid`, `bridgeNoHistoryBackfill` (binary).
- **Local listeners.** On the 4 bridged sessions: one Unix socket each, the inbox socket under `$XDG_RUNTIME_DIR/cc-socks/`. Every `claude-desktop` session checked (4 bridged, 2 not) also listens on one `127.0.0.1` TCP port; the one `sdk-cli` session checked does not. So that port tracks the desktop entrypoint, not the bridge. Not identified and **not probed** (owner's sessions).
- **Binary.** API paths under `/v1/code/sessions`, `/v1/code/environments/…/host_requests`. The message `origin` kinds seen in the binary include `human`, `peer`, `bridge`, `remote`, `channel`; the peer identity is kernel-verified. A desktop host can declare some origins over its own stdio, which maître does not own.

Verdict: **NO-GO.** The user-origin path exists only between claude.ai/the phone and the session, through Anthropic's servers with the user's account.

## 2. The terminal path (Question 2)

### 2a. Proof it is the user

Transcript lines of the same throwaway session (measured):

| How the text got in | `origin.kind` | `promptSource` | Claude is told |
|---|---|---|---|
| tmux `send-keys -l` + `Enter`, idle | `human` | `typed` | plain user turn |
| tmux, typed while busy | `human` | `queued` | plain user turn |
| tmux `paste-buffer -p` + `Enter` | `human` | `typed` | user turn; ≥3 lines wrapped in `<pasted_content>` |
| herdr `agent prompt` (idle, busy) | `human` | `typed` / `queued` | plain user turn |
| inbox socket post | `peer` (`from: "unknown"`, `verifiedPeerPid`) | `system` | "Another Claude session sent a message … not typed by your user" |

### 2b. Multi-line

| Method | n | Result |
|---|---|---|
| tmux `send-keys -l` with LF inside, then `Enter` | 2 | newline kept, one message: `'…GAMMA-1\nand then: GAMMA-2'` |
| tmux `send-keys -l $'\n'` alone | 1 | newline in the input, no submit |
| tmux `send-keys -l $'\r'` | 1 | **submits** |
| text ending in `\`, then `Enter` | 1 | Enter becomes a newline, nothing submitted |
| tmux `load-buffer` + `paste-buffer -p -d`, 2 lines, `Enter` in the same tmux command | 1 | inline, submitted, no Enter swallowed |
| same, 3–4 lines (one with CRLF) | 2 | collapsed to `[Pasted text #1 +N lines]`, submitted as `<pasted_content id=…>…</pasted_content>`; CRLF became a blank line |
| herdr `agent prompt` with LF | 1 | intact |
| herdr `agent prompt` with CR | 1 | CR became LF, no early submit |
| tmux `load-buffer -` (stdin) + `paste-buffer -r -d` (no `-p`), 4 lines, leading `-`, trailing `;` | 1 | inline, intact, not wrapped; separate `Enter` submitted it |
| same with a CR inside | 1 | **submits** the part before the CR |

Recommended for tmux, text on stdin so tmux never parses it:

```bash
printf %s "$text" | tmux -S "$sock" load-buffer -b maitre-fu -
tmux -S "$sock" paste-buffer -r -d -b maitre-fu -t "$pane"
tmux -S "$sock" send-keys -t "$pane" Enter
```

`-r` keeps LF as LF (without it tmux turns LF into CR, which submits). Strip `\r` and refuse a trailing `\` first. Avoid bracketed paste (`-p`) for follow-ups: the `<pasted_content>` wrapper changes what the model sees. Whether a much longer unbracketed text trips Claude's own paste detection was not tested.

### 2c. Leading and embedded characters

- `!` at the start: shell mode, the command runs at once with no permission prompt and no `UserPromptSubmit` (measured, both backends). **Refuse.**
- `/` at the start: the slash command runs (measured `/rename`, `/exit`). It is the user's own power, so it is allowed only if the user explicitly typed a command in maître; otherwise refuse.
- `@` mid-text with the typeahead open: `Enter` submitted the text as typed (measured n=1). Thin evidence; keep `@` but verify through the hook.
- `#` at the start: not tested.

### 2d. Blocked, busy, drafting

| State | Registry | herdr | What typing does |
|---|---|---|---|
| idle, empty input | `idle` | `idle` | new turn |
| busy | `busy` | `working` | queued and delivered into the running work (`promptSource: "queued"`); whether the running turn finished first was not checked |
| permission dialog | `waiting` / `permission prompt` (same 50 ms poll as the dialog) | `blocked` | letters dropped, **Enter approves option 1**; herdr `agent prompt` refuses |
| question | `waiting` / `input needed` | (not measured) | Enter would pick the highlighted option |
| user drafting | `idle` | `idle` | appended to the draft |
| tmux copy-mode (`#{pane_in_mode}=1`) | unchanged | n/a | keys go to copy-mode, nothing reaches Claude (measured n=1) |

Pane check for an empty input: the prompt line is `❯` followed by a no-break space and nothing else (`capture-pane -p -e`). A grey suggestion can sit there too: measured as `❯ ` + `ESC[2m` (dim) + `Try "refactor <filepath>"` + `ESC[0m` (n=1), while a draft is plain text after `ESC[39m` (n=1). Typing over the suggestion is fine (the first prompt in tmux and in herdr both went over it). Tell it apart by the dim SGR, not by its text.

### 2e. Mapping a registry pid to a pane

Most registry sessions here are `claude-desktop` or `sdk-cli` and have **no pane**: the terminal path cannot reach them. For a `cli` session, find the pane whose `#{pane_pid}` is the claude pid or one of its ancestors (`/proc/<pid>/stat` ppid chain), on the user's tmux server or herdr session. In this spike the pane pid was claude itself (started with `exec`). Refuse when no pane or more than one pane matches. Not tested against the owner's real tmux server (out of bounds).

## Recommended refusal rules

maître types a follow-up only when **all** hold, checked immediately before sending:

1. The session has exactly one pane (tmux or herdr) mapped from its pid; otherwise fall back to the inbox socket and say it will arrive as "another session".
2. Registry `status == "idle"` and no `waitingFor`; with herdr, also `agent_status == "idle"` (use `agent prompt`, which refuses `blocked` itself).
3. tmux `#{pane_in_mode} == 0`.
4. The pane's prompt line is empty (or only the dim suggestion): no draft, no dialog text on screen.
5. The text has no `\r`, does not start with `!`, does not end with `\`, and starts with `/` only when the user typed a command on purpose.
6. After sending: confirm a new transcript line with `origin.kind: "human"` and the exact text (needs nothing installed in an adopted session), or a `UserPromptSubmit` with the exact text where maître's hook is loaded. If neither comes within a few seconds, re-read the pane and tell the user; never send `Enter` again blindly.

Do not type while `busy`, even though it would queue: the user may be about to answer something, and the queued text joins the running turn.

## Caveats

- The throwaway ran without the owner's settings. **Vim mode** (typed letters become motions in NORMAL mode) and custom keybindings (for example rebinding Enter or Ctrl+J) would change every result above; maître must refuse when it cannot rule them out, or detect the vim mode indicator on the pane.
- One tmux client size (200×50) and one herdr pane; long single-line text that wraps was not tested.
- Between the last check and the keystrokes there is still a race (a dialog can open in that window). The hook confirmation in rule 6 is what catches it, after the fact.

## Leftovers

- `~/.claude.json`: trust entry with key `projects["/run/user/<uid>/maitre-fu-fb5639ac/work"]` (written by Claude when the dialog was accepted; not edited).
- `~/.claude/projects/-run-user-<uid>-maitre-fu-fb5639ac-work/`: the throwaway transcripts (two sessions in tmux, one in herdr).
- `$XDG_RUNTIME_DIR/maitre-fu-fb5639ac/` (plugin, logs, start scripts) and the pointer file `$XDG_RUNTIME_DIR/maitre-fu-current`; both go away on logout.
- Scratchpad dirs under `/tmp/claude-<uid>/s/` created by the throwaway sessions; a persisted WebFetch result in this session's tool-results folder.
- Removed: all three throwaway `claude` processes (killed by pid, or `/exit`), the private tmux server (exits with its only pane; `tmux -S … ls` says "no server running"), herdr session `maitre-verify-f4ba91` (`herdr session list` shows only `default`, `maitre`, `maitre-spike-b`; no process with that name in `ps`).

## Addendum: does herdr name a pane's process? (03-12-2026)

Measured read-only on a throwaway herdr 0.8.2 session `maitre-verify-<rand>` (server under `env -i`, two workspaces running a plain shell, no `claude`), deleted afterwards (`herdr session list` showed only `default`, `maitre`, `maitre-spike-b`; no process left with its name). Outputs trimmed; host, user and paths replaced.

- `herdr pane get <pane>`, `herdr pane list`: `pane_id`, `tab_id`, `workspace_id`, `terminal_id`, `cwd`, `foreground_cwd`, `terminal_title`, `agent_status`, `scroll`. **No pid, no tty.**
- `herdr agent list`: `{"agents":[]}` for shell panes; no pid either.
- `herdr pane process-info --pane <pane>`: **yes.**
  ```
  {"process_info":{"foreground_process_group_id":<n>,"foreground_processes":[{"argv":["sleep","301"],"name":"sleep","pid":<n>,...}],"pane_id":"w2:p1","shell_pid":<m>}}
  ```
  With `exec sleep 300` in the pane, `shell_pid` and the foreground group were both the sleep's pid (n=1); with a child `sleep 301`, `shell_pid` was the shell and the foreground group the sleep's (n=1). `ps` agreed on pid, pgid and tpgid. The tty is not in the reply, but `readlink /proc/<shell_pid>/fd/0` gave the pane's `/dev/pts/<n>`, and the foreground process's `stat` had `tpgid == pgrp`.
- Caveat: `foreground_processes[].name`/`argv` were stale once (a running `od` was listed as `/bin/bash`, n=1), while the pids were right. maître uses only the pids.
- `pane send-text <pane> $'ab\ncd'`, then `pane send-keys <pane> enter`, then `pane send-text <pane> -x`, read by `dd` on a raw tty: bytes `a b \n c d \r - x` (n=1). So send-text passes LF as LF (the byte tmux `paste-buffer -r` sends, which Claude Code takes as a new line), `enter` is a CR, and a leading `-` is literal. Texts `-h`, `--help`, `--`, `-` also arrived literally (n=4). None of this was run against a real Claude.

Verdict: herdr keeps the follow-up, with the same binding as tmux: `shell_pid` must be claude's pid or an ancestor, its stdin tty claude's own, and the foreground group claude's process group. A leading `-` stays refused on herdr until it is measured against a real Claude.

Since the addendum fix wave, maître does not use `UserPromptSubmit` as proof of delivery (TL;DR 5, rule 6): its plugin strips the prompt, so only the transcript line confirms a typed follow-up.
