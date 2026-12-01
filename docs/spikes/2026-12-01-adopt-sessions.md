# Spike: adopting Claude Code sessions already in progress

Date: 01-12-2026. Linux, Claude Code 2.1.333, herdr 0.8.2 (Claude detection manifest 2026.10.11.1), tmux 3.4, Node 20.19.2, subscription login. Throwaway sessions on `--model haiku` (one resume on `sonnet`). maître at `main` 4fb84db, built `dist/`.

The question: on first run, can maître take over the Claude Code sessions a user already has open, and keep them going as rooms? A running Claude cannot get maître's hooks without editing `~/.claude/`, so there are two paths:

- **A. Adopt in place.** The session keeps running where it is. maître only watches it.
- **B. Stop and resume.** The original process ends, then `claude --resume <id>` runs in a maître room, with maître's flags and hooks, in the session's original folder.

## Setup and isolation

- Own herdr session `maitre-adopt-spike`, started with every `CLAUDECODE`, `CLAUDE_*` and `ANTHROPIC_*` variable unset and `DISABLE_AUTOUPDATER=1`.
- herdr itself kept the real `XDG_CONFIG_HOME`. With a temp one, its socket path is too long for a Unix socket ("local socket name length exceeds capacity of sun_path"). So its session folder was `~/.config/herdr/sessions/maitre-adopt-spike`, deleted at the end with `herdr session delete`.
- Every pane exported a temp `MAITRE_HOME`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME` before it ran `claude` or maître. The maître CLI calls (`janitor --dry-run`, `room list`, `room wake`, `room close`) ran with a temp `MAITRE_HOME` and `XDG_DATA_HOME`, `MAITRE_HERDR_SESSION=maitre-adopt-spike`, and the real `XDG_CONFIG_HOME` for herdr's socket. maître reads `XDG_CONFIG_HOME` only in `setup` and `open-app`, which did not run. `maitre serve` and `maitre lounge` never ran.
- **Original** = a plain `claude --model haiku` started by hand in a herdr tab: the user's own session, with no maître hooks.
- **Room** = `maitre room run <room> -- --model haiku --resume <id>` in a new herdr tab in the original's folder. So the resumed Claude had maître's `--settings` hook file, prompt, agents, `--permission-mode auto` and `MAITRE_ROOM`, exactly as a wake runs it.
- **Desktop-like** = `claude --input-format stream-json --output-format stream-json --verbose` with `CLAUDE_CODE_ENTRYPOINT=claude-desktop`, driven by a script over pipes, with no TTY. This imitates what the desktop app's children look like. It is a simulation: the app itself was never used.
- Real sessions on the machine (11 children of the Claude desktop app, one of them the session that launched this spike) were only observed: process info, the registry's key names and enum values, file names and mtimes. None was stopped, resumed or written to. No real transcript was read.
- The real `HOME` was kept, so the user's own hooks and plugins ran in every throwaway (their `SessionStart` output showed in the panes), and herdr's Claude hook reported each session id to the spike's herdr.
- Kills were by PID, only on processes the spike started.
- Sample sizes are small; each finding gives its `n`.

## TL;DR

1. **Live sessions can be found without hooks.** Claude Code keeps a registry of running sessions: one file per process, `~/.claude/sessions/<pid>.json`, with `pid`, `procStart`, `sessionId`, `cwd`, `entrypoint`, `kind`, `status` and more. For all 16 live Claudes checked (11 desktop, 5 spike), `pid`, `procStart` (the process start time in `/proc/<pid>/stat`) and `cwd` (`/proc/<pid>/cwd`) matched the process. That is the pid → session id map. herdr's `agent list` also carries the session id, but only because herdr's own Claude hook is installed in the user's settings.
2. **Where a session runs is readable from `/proc`.** `HERDR_PANE_ID` in its environment means a herdr pane, `TMUX` means tmux, a parent `claude-desktop` with `entrypoint: "claude-desktop"` and stdin not a TTY means the desktop app. All 11 real live sessions on this machine are desktop-app children (no TTY, stream-json, 10 of 11 started with `--resume <id>`).
3. **Path A has three read-only sources, not one.** (a) herdr's status, only for a herdr pane: `idle`, `working`, `blocked`, `done`, `unknown`, derived from regexes on the screen and the terminal title. Nothing else. (b) The registry's `status`, for any host: `idle`, `busy`, `waiting` (with `waitingFor`: `input needed` for a question, `permission prompt` for a permission), `shell` (a background shell after the turn). It never changed after herdr, and changed one poll (0.5 s) earlier in 5 of the changes (n=1 session) `[12-pathA-timeline.jsonl]`. (c) The transcript, for any host: tool calls with their input, the question and its options, subagents, the last reply. (b) and (c) are undocumented internals.
4. **Stop-and-resume survives a hard stop.** Originals killed with SIGTERM (n=1) or SIGKILL (n=2) in the middle of a running tool call resumed in a maître room with the **same session id**: `SessionStart` 0.8–1.6 s after the command, herdr `idle` 3.9–6.1 s after (n=7 resumes in all). The transcript ends with a `tool_use` and no `tool_result`. On resume Claude Code adds an error `tool_result` and shows "No result recorded for 1 call … Interrupted"; the next prompt ran normally (n=2). A half-finished tool call is not a problem for the conversation.
5. **SIGTERM is clean, SIGKILL is not.** SIGTERM (n=3): the registry file is gone at the first poll (0.54–0.64 s after the signal, while the process still runs), the process exits within 1.75 s, its tool's child processes go with it (n=1), and it prints `Resume this session with: claude … --resume <id>`. SIGKILL (n=2): the registry file stays, still `busy`. One run (B4) watched it for over 180 s, until the next Claude start removed it (n=1); the other (B3) was watched for about 9 s. The running tool's processes keep running after the kill (alive 9 s later in both, n=2); only in B3 (n=1) they were seen running on as orphans under systemd until they finished.
6. **How to know the original is gone:** its `/proc/<pid>` is gone or its start time no longer equals the registry's `procStart`, **and** no other live registry entry has the same `sessionId`. A live session can still be resumed a second time without error (n=1): both Claudes run on one conversation. The registry then lists two live pids with that `sessionId`, and herdr two panes with that `agent_session`.
7. **The "resume from summary / full" question did not appear** (1 attempt, thresholds lowered to 1 minute and 1 token). From the 2.1.333 code it also needs a summary precomputed by the earlier run, behind server-side feature flags that were off in the test environment, so it could not appear here. The code has a second resume-time question, a "cold resume" usage warning; it did not appear either (1 attempt: a 155k-token session resumed on another model; its percent threshold is unknown). Both are dialogs, so the registry says `waiting` / `dialog open` (from the code); herdr's status for them was not measured.
8. **Desktop app: not verified with the real app.** A desktop-like (stream-json) session resumes in a TUI room with the same id, and the same file goes on with `entrypoint: "cli"` lines (n=1). In a folder the CLI never trusted, the resume stops on the folder-trust dialog (herdr `blocked`, no `SessionStart`), and maître's `trustScope` is `outside`, so only the user can answer (n=1). What the app does when its child dies is unknown. It starts its children with `--resume <id>`, so it may start a second Claude on the same conversation.
9. **A room whose folder or tab maître did not create is not safe today.** The janitor refuses a foreign folder ("outside maître's folders", an `error` on every tick) and so does `room wake` (both measured). `maitre room close` does not check the folder: on a hand-written record whose tab carried maître's own label in maître's herdr session, it wrote minutes, the user-style Claude in that tab exited and the tab was closed (measured; the `/exit` it types is from code). It left the folder alone. With the user's own label or another herdr session, `probeRoom` would call the room `not running` instead (from code). A running adopted room with no hook events is never closed or parked by the janitor (`not idle`, measured); one maître sees as not running hits the folder guard and errors on every tick (measured on the scratch record).
10. **Outcome record:** any `via` other than `route` or `hand` becomes `null` today and lands under "Origin unknown". The registry has no model. `history import` would count an adopted session a second time (from code).

## 1. Discovering live sessions

### The registry

`~/.claude/sessions/` holds `<pid>.json` for each running Claude, plus a `<pid>.<64 hex>.key` file beside some of them (not opened). Keys seen, across all live files:

`pid`, `sessionId`, `cwd`, `entrypoint`, `kind`, `status`, `statusUpdatedAt`, `updatedAt`, `startedAt`, `procStart`, `version`, `name`, `nameSince`, `nameSource`, `messagingSocketPath`, `peerProtocol`, `peerFeatures`, `pidDomain`, `hostSessionId`, `bridgeSessionId`, `asksForConvertedSkills`, and `waitingFor` while blocked.

Values seen (spike sessions, read in full; real sessions, enum fields only):

| Key | Values |
|---|---|
| `entrypoint` | `cli` (a terminal), `claude-desktop` (the app's children, and the desktop-like run, which sets `CLAUDE_CODE_ENTRYPOINT`) |
| `kind` | `interactive`, for both |
| `status` | `idle`, `busy`, `waiting`, `shell` |
| `waitingFor` | `input needed` (AskUserQuestion), `permission prompt` (a Bash permission). The binary also has `dialog open` (most dialogs, the resume-summary one included), `goal proposal`, `sandbox request`. |
| `procStart` | equals field 22 (start time) of `/proc/<pid>/stat` in all 16 checked |

- **Lifetime.** `/exit` removes the file (n=1). SIGTERM removes it before the process exits (n=3, gone at the first poll, 0.54–0.64 s). SIGKILL leaves it (n=2, at the next poll), with the status it had (`busy`), until another Claude starts and sweeps it (one stale file was still there at 180 s and gone right after a resume started; n=1). So the file alone never proves a session is alive.
- **No model** is in the registry. The transcript's assistant lines carry `message.model`.
- `bridgeSessionId` is set when Remote Control is on (the test machine's settings turned it on at startup).
- **Transcript path.** The registry has none. Transcripts are `~/.claude/projects/<folder>/<sessionId>.jsonl`, where `<folder>` is the cwd with every non-alphanumeric character as `-`. A long cwd is cut to about 200 characters and gets a `-<6 chars>` hash suffix, so two sibling folders with a long common prefix map to different, unguessable names. Find a transcript with `projects/*/<sessionId>.jsonl`, as `findTranscripts` already walks every folder.

### `/proc`

For each process whose `comm` is `claude`: `/proc/<pid>/cmdline` (flag names only), `/proc/<pid>/cwd`, `/proc/<pid>/fd/0`, the parent chain, and a few environment names. Only these names were read from the environment: `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_SOCKET_PATH`, `TMUX`, `TMUX_PANE`, `TERM_PROGRAM`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDECODE`, `MAITRE_ROOM`.

| Host | Signs (measured) |
|---|---|
| herdr pane | `HERDR_ENV=1`, `HERDR_PANE_ID`, `HERDR_SOCKET_PATH` (names the herdr session); stdin a pty; `entrypoint: cli` |
| tmux | `TMUX`, `TMUX_PANE`, `TERM_PROGRAM=tmux`; parent `tmux: server`; stdin a pty; `entrypoint: cli` (n=1) |
| Claude desktop app | parent chain `disclaimer` → `claude-desktop`; stdin a pipe; flags `--input-format`, `--output-format`, `--include-partial-messages`, `--replay-user-messages`, `--permission-prompt-tool`, `--setting-sources`, `--settings`, `--model`, `--permission-mode`, and `--resume` (10 of 11); `CLAUDE_CODE_ENTRYPOINT=claude-desktop` |
| SDK host in general | stdin not a TTY, `--input-format stream-json` |
| plain terminal | stdin a pty, none of the above (not exercised) |
| IDE extension | not present on this machine |

For a process started with `--resume <id>` the id is also in its command line, and it matched the registry in all 10 such desktop children.

### herdr

`herdr agent list` (one herdr session at a time, `--session <name>`) gives, per pane, `agent_status` and `agent_session: {agent, kind: "id", source: "herdr:claude", value: <session id>}`. The id comes from herdr's own hook in the user's `~/.claude/settings.json` (`~/.claude/hooks/herdr-agent-state.sh`, installed by `herdr integration install claude`), which reports only `session_id`, `transcript_path` and the `SessionStart` source to herdr, on `SessionStart`. Without that integration, herdr has no session id. Before the first `SessionStart` (a pane stuck on the trust dialog) there is no `agent_session` either.

## 2. Path A: adopt in place

### What herdr's status is

`herdr agent explain <pane> --json` shows how herdr decides. The status comes from a remote-updated manifest (`~/.local/state/herdr/agent-detection/remote/claude.toml`, version 2026.10.11.1) of regex rules on screen regions and the terminal's OSC title, with priorities:

| State seen | Matching rules (measured) |
|---|---|
| `working` | `osc_title_working` (spinner in the title), `live_turn_working` (bottom 12 lines) |
| `blocked` (question) | `live_blocked_form` (text after the last horizontal rule) |
| `idle` | `live_prompt_box`, `osc_title_idle` |

Other rules in the manifest: `background_agents_working`, `background_mcp_task_working`, `btw_overlay_working`, `bash_permission_prompt`, `generic_permission_prompt`, `mcp_elicitation_prompt`, `dynamic_workflow_prompt`, `model_picker_menu`, `transcript_viewer`. herdr's hook feeds no state at all, only the session id. `done` was seen on unfocused panes after a turn ended (maître already maps `done` to idle).

### Timeline of one original (n=1)

Every 0.5 s: herdr `agent get`, the registry file, and the transcript's last line.

| Step | herdr | registry `status` | transcript |
|---|---|---|---|
| startup, before trust is answered | `blocked` | not checked | none |
| prompt submitted | `working`, ≤ 0.5 s after the registry | `busy` | user line |
| Bash running (15 s) | `working` | `busy` | `tool_use` Bash, with `command` |
| turn ended | `idle` | `idle` | assistant text, `end_turn` |
| background subagent running, main turn already ended | `working` for 15 s more | `busy` | `tool_use` Agent, then `tool_result`, then `end_turn`; the subagent writes `<id>/subagents/agent-<id>.jsonl` and `.meta.json` |
| AskUserQuestion | `blocked`, 0.5 s after the registry | `waiting`, `input needed` | `tool_use` AskUserQuestion with `questions`, written 0.2 s before the registry changed |
| Bash permission (manual mode) | `blocked`, 0.5 s after the registry | `waiting`, `permission prompt` | `tool_use` Bash, no result yet |
| background shell after the turn | `idle` | `shell` | `tool_use` Bash with `run_in_background` |
| SIGTERM, shutting down | `blocked` or `done` for about 1 s | file gone | unchanged |
| process gone | `agent_not_found` | file gone (SIGKILL: stays) | unchanged |

### What each source can and cannot show

| | herdr | registry | transcript tail |
|---|---|---|---|
| Hosts | herdr panes only | any | any |
| working / idle | yes | yes (`busy` / `idle`) | indirectly (a user line without its `end_turn`) |
| needs you | `blocked`; the kind is in `agent explain` (rule id), not in `agent get` | `waiting` + kind (`input needed`, `permission prompt`, `dialog open`) | the question and its options, the Bash command or file of a permission |
| tool steps | no | no | yes, name and input |
| subagents | no (stays `working`) | no (stays `busy`) | yes (`Agent` tool use, `subagents/` files) |
| last reply | no | no | yes |
| background shell | no (`idle`) | yes (`shell`) | yes |
| session id | only with herdr's Claude hook | yes | file name |
| alive / gone | `agent_not_found` | not reliable after SIGKILL | no |
| can maître type into it | yes, through herdr keys | no | no |
| stability | herdr's manifest is updated remotely | undocumented, has `version` | undocumented, new line types appear |

For the parallel **Codex** spike, the herdr-only answer is: five states (`idle`, `working`, `blocked`, `done`, `unknown`), from screen and title regexes in a per-agent manifest (the 0.5 s lag above was measured on Claude's manifest only), and nothing more (no steps, no subagents, no last reply; the kind of block is available from `agent explain`, not from `agent get`). herdr ships an integration for Codex too, a `SessionStart` hook that only reports the session id (see the Codex spike). Codex's own session files were not looked at.

### Path A in maître today (from code)

- `probeRoom` only looks at maître's own herdr session (`herdrSession(env)`, default `maitre`), and only at a tab whose label is `<project> / <room>`. A session adopted in place usually runs in another herdr session, or in a tab with the user's label, so maître would call it `not running`.
- The lounge state comes only from hook lines in `events.jsonl`. An adopted-in-place room has none, so its reducer state is never `ready`/`coffee`, and the janitor answers `skip  not idle` forever (measured on a hand-written record). That is safe, but nothing ever closes or parks it.

## 3. Path B: stop and resume

### Kills in the middle of a tool call

The original ran `python3 -c 'import time; time.sleep(40)'` in the foreground. The kill came 3 s after the transcript showed the `tool_use` with no result. (In an earlier try, Claude Code refused a foreground `sleep 60` and the model then ran it in the background, so a Python sleep was used.)

| | SIGTERM (n=1 mid-tool; n=3 exits) | SIGKILL (n=2) |
|---|---|---|
| process exit | ≤ 1.75 s | immediate |
| registry file | gone at the first poll (0.54–0.64 s), before exit | stays, `busy` (B3 watched ~9 s; B4 ≥ 180 s, n=1) |
| tool's child processes | gone (n=1) | keep running (n=2); reparented to systemd (B3 only, n=1) |
| screen | `Resume this session with: claude --model haiku --resume <id>` | the shell's "Killed" |
| herdr | `done` (n=1) or `blocked` (n=1) for about 1 s, then `agent_not_found` | `agent_not_found` at the first poll |

Transcript end after the kill (keys only, both signals):

```
{"type":"assistant", "message":{"content":[{"type":"tool_use","name":"Bash", …}], "stop_reason":"tool_use"}, …}
… then only metadata lines: "bridge-session", "cost-state", "last-prompt", "data-flow-records", "file-history-snapshot"
```

No `tool_result`. Metadata line types seen in 2.1.333 transcripts, besides `user`/`assistant`/`system`/`attachment`: `api-request`, `api-request-blob`, `queue-operation`, `bridge-session`, `session-owner`, `cost-state`, `data-flow-records`, `tools-used`, `ai-title`, `last-prompt`, `mode`, `permission-mode`, `atis-latch`, `file-history-snapshot`. A reader must skip what it does not know.

### The resume

| Original stopped by | Resume in a room | `SessionStart` after the command | herdr `idle` after |
|---|---|---|---|
| SIGTERM at rest, background shell running (n=1) | same id | 0.8 s | 3.9 s |
| SIGTERM mid-tool (n=1) | same id | 0.9 s | 3.9 s |
| SIGKILL mid-tool (n=2) | same id | 1.4 s, 1.3 s | 4.0 s, 6.1 s |
| `/exit` (n=1) | same id | 1.2 s | 3.9 s |
| SIGTERM, desktop-like stream-json (n=1) | same id | 1.6 s | 4.6 s |
| `/exit`, 155k tokens, resumed on another model (n=1) | same id | 1.0 s | 4.3 s |

- All resumes ran in the original's own folder; the file under `~/.claude/projects/` stayed the same.
- After a mid-tool kill, the resumed screen shows the call as `No result recorded for 1 call` / `Interrupted · What should Claude do instead?`. In the transcript, at resume time, Claude Code appends a `user` line with a `tool_result` for that id and `is_error: true`, then an `assistant` line with `stop_reason: "stop_sequence"`. A new prompt then ran normally: `UserPromptSubmit`, `Stop` (n=2; n=3 with the desktop-like resume).
- A background shell (`run_in_background`) dies with its Claude. The resume shows `Background shell command didn't finish before the previous session ended` (n=1). The work it was doing is lost; Claude is not told to redo it.
- maître's hook lines after each resume: one `SessionStart` with the expected id, no `agent_id` (n=7). After the next prompt: `UserPromptSubmit`, `Stop`, then a `SubagentStop` carrying a `last_message` that looks like a prompt suggestion (n=2). The phantom `SubagentStop` after `Stop` is already known (§6.4); here it had a non-empty message.

### Is the original gone? (gap 3)

Measured facts: the registry file goes on SIGTERM and `/exit` but not on SIGKILL. A second resume of a live session works with no error (n=1 on 2.1.333, as M3b found on 2.1.332). Its only on-screen sign was:

```
● Remote Control not started here · another Claude Code on this machine (started 1m ago) already has
  Remote Control for this conversation …
```

That line exists only because the test machine's settings turn Remote Control on at startup. Meanwhile the registry listed two live pids with the same `sessionId`, and herdr two panes with the same `agent_session`.

Rule: before resuming `<id>`, the original pid `P` (from the registry) counts as gone when `/proc/P` does not exist, or its start time differs from the registry's `procStart` (pid reuse). Then no live registry entry (pid alive, `procStart` matching) may have `sessionId == <id>`. Re-check right before typing the resume command. After the resume, keep checking for a second live entry with that id: the desktop app may start one.

### Resume-time questions (gap 2)

From the 2.1.333 binary (strings and minified code, not documentation):

- **Resume from summary.** Text: "This session is <age> old and <n> tokens. Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less." Options: `Resume from summary (instant, recommended)` (runs `/compact`), `Resume full session as-is`, `Don't ask again` (sets `resumeReturnDismissed` in the global config). It is asked only when all of these hold:
  - a server-side feature flag that was on in the test environment;
  - `resumeReturnDismissed` not set;
  - the last user or assistant message older than `CLAUDE_CODE_RESUME_THRESHOLD_MINUTES` (default 70);
  - the session at least `CLAUDE_CODE_RESUME_TOKEN_THRESHOLD` tokens (default 100,000);
  - a summary precomputed by the earlier run, at most 7 days old, rehydrated at resume. That needs further server-side feature flags, which were **off** in the test environment. Without the summary the question is skipped (`skipped_no_summary`).

  Measured: a resume with both thresholds lowered to 1 (minutes, tokens), about 90 s after the session's last message, showed no question (n=1). That fits the code, so it says nothing about accounts where the flags are on. maître's `cleanEnv` drops every `CLAUDE_CODE_*` variable, so a user's own threshold settings would not reach a room; the spike set them through a `claude` wrapper script placed first on `PATH`. That the variables reached the room's Claude process was not saved, so it is not shown as measured.
- **Cold resume usage warning.** A separate dialog for a resume whose prompt cache expired or whose model changed, when the resumed context would cost at least some share of the 5-hour limit (dialog fields `inactiveSince`, `contextTokens`, `percentOfFiveHourLimit`). A 155k-token session resumed on `sonnet` after `haiku` did not show it (n=1).
- **What maître should do with either:** both are dialogs, so the registry says `waiting` / `dialog open` (from the code) and herdr most likely `blocked` (not measured). maître's M3b recipe already treats `blocked` without the trust dialog's text as "needs the user". If maître ever answers it, `Resume full session as-is` keeps the conversation the user expects; never `Don't ask again`, which changes the user's global config.
- **Folder trust** (measured, n=1): a resume in a folder the CLI never trusted stops on the trust dialog; herdr `blocked` at 4 s, no `SessionStart`. A desktop or SDK session can run in such a folder, since it never asks. Esc (`No, exit`) ends the run without recording trust. A git repo inside a trusted folder is asked again (n=1).

## 4. The Claude desktop app

What is known (process info, measured on the real app's children, read-only):

- Each desktop session is a `claude` child of the app (through a `disclaimer` wrapper), with stdin and stdout as pipes in stream-json, `CLAUDE_CODE_ENTRYPOINT=claude-desktop`, and its own `--settings`, `--setting-sources` and `--permission-prompt-tool`. 10 of 11 were started with `--resume <id>`.
- Each has a registry entry like a terminal session (`kind: "interactive"`, `entrypoint: "claude-desktop"`, `status`), and 5 of 11 have a `bridgeSessionId`.
- Its environment holds more than `CLAUDE_CODE_*`: `CLAUDE_PID`, `CLAUDE_EFFORT`, `CLAUDE_DESKTOP_*`, `CLAUDE_AGENT_SDK_*`, `CLAUDE_PREVIEW_*`, `ANTHROPIC_BASE_URL`, `DISABLE_MICROCOMPACT` (names seen in this spike's own environment, which was started from a desktop session). maître's `cleanEnv` keeps all of those, so a room or herdr server started from inside a desktop session inherits them. Their effect on a room was not measured.

What was measured on the desktop-like simulation (n=1 each):

- SIGTERM: exit 143 in ≤ 1.1 s, registry file gone at the first poll (0.54 s).
- Resume in a TUI room in the same folder: same id, replayed, a new prompt worked. The same transcript then holds lines with `entrypoint: "claude-desktop"` (`promptSource: "sdk"`) followed by lines with `entrypoint: "cli"` (`promptSource: "typed"`).
- In a folder the CLI never trusted, the room stops on the trust dialog (see §3).

Not verified, and what it would take:

- **Path A** for a desktop session: read-only only. There is no pane to read or type into. The registry and the transcript work as for any host.
- **Path B**: the original must be stopped through the app (closing or stopping that session in it), not by killing the child: what the app does when its child dies (an error, a silent restart with `--resume`, or a restart on the next message) was not tested. Because the app starts children with `--resume <id>`, opening that session in the app again later would most likely start a second Claude on the same conversation while the room runs. maître should watch the registry for a second live `sessionId` and warn.
- The room loses what the app passed (`--settings`, `--setting-sources`, `--permission-prompt-tool`): it runs with maître's hooks and the user's normal settings instead, and its permission prompts appear in the TUI.
- A desktop session's folder can be one the app manages. The app can remove its own worktrees (it offers a clean-up-worktrees tool to the agents it runs; seen in a tool list, not used), so a room there can lose its folder under maître. Whether those folders are trusted for the CLI is unknown.
- **The owner's case** (adopt the very session that drives the adoption): the adopter must not run as a tool of that session. SIGTERM to a Claude kills its tools' processes (measured), so a `maitre adopt` started from that session's Bash would die with it. Run the adoption from a terminal, or from another session, or detach it fully.

## 5. Folders and tabs maître did not create

### What the code assumes today

- `ownedDir` (`src/vault.ts`) is the one gate before anything destructive: the folder must resolve to exactly `$MAITRE_HOME/worktrees/<project>/<room>` or `$MAITRE_HOME/scratch/<room>`.
- The janitor calls it on every decision (`closeIfClean`) and inside `closeWith` for a janitor close, so it never removes a worktree or moves a scratch folder elsewhere. The cost: the room is an `error` on every tick.
- `wakeRoom` calls `ownedDir` unconditionally.
- `closeWith(…, 'user')` (`maitre room close`) does **not** call it. A close by hand never removes the folder (only the janitor does), but it runs the pending checks in `rec.dir` (git status, and for a code room `git fetch origin <branch>` and `gh pr list`), writes minutes from it, and then `closeRoomTab`: `/exit` into the tab's Claude when its input box is empty, then `closeLabeledTabs`, which closes every tab with the room's label.
- `createWorktree` refuses an existing path that is not a worktree of the project on the room's branch, so it never adopts a folder by accident.
- `maitre` (the start in a terminal) closes the stale tabs of rooms whose Claude is gone, by label (from the design doc §6.6, not read in code).
- `createLabeledWorkspace` and `closeBareTabs` never close a tab that holds an agent.

### Measured, on hand-written records in a temp `MAITRE_HOME`

A `code` room whose `dir` is a throwaway git repo with an uncommitted file, and a `scratch` room whose `dir` is a throwaway folder with a file. The code room's record pointed at a tab the spike created **with maître's own label** (`proj / adopt-code`) **in maître's herdr session**, so `probeRoom` saw it as running; a user-style `claude` ran in it, in the scratch folder (its git repo would have needed one more trust answer). The scratch room was dead (no tab) with one `SessionStart` line naming an exited session:

| Command | Result |
|---|---|
| `maitre janitor --dry-run` | code room with a live Claude and no events: `skip  not idle`; dead scratch room: `error  room adopt-scratch: … is outside maître's folders` |
| `maitre room list` | both listed; the scratch room as `parked — wake: maitre room wake adopt-scratch` |
| `maitre room wake adopt-scratch` | refused: `… is outside maître's folders`; no tab created |
| `maitre room close adopt-code` | wrote minutes; the live Claude in the tab exited and the tab was closed (the `/exit` is from code); wrote an outcome line (`via: "hand"`, `closedHow: "hand"`, `lastEventAt: null`). Both folders unchanged, the uncommitted file included. No transcript was left by the minutes call. |

### What must change so maître never removes or cleans what it did not create

1. **Record ownership explicitly.** For example `owned: { dir: false, tab: false }` or `adopted: { mode: "in-place" | "resumed", at }`. Never infer it from the path alone.
2. **Folder.** For a room whose folder maître did not create: never `git worktree remove`, never `moveScratch` (it would move the user's files into the vault), never delete. Keep `ownedDir` as the gate for owned rooms. Let `wakeRoom` accept a foreign `dir` only for an adopted room, after checking it still exists and is the recorded folder.
3. **Pending checks in someone else's folder.** Decide whether the janitor may `git fetch` in the user's main checkout (it updates `refs/remotes/origin/<branch>` there). The main checkout is usually on its base branch with local changes, so it will nearly always be pending: fine, it errs on the safe side.
4. **Tab.** For a room adopted in place: never type `/exit`, never `closeLabeledTabs` or close by label, never treat it as stale at `maitre` start. `maitre room close` on it should only forget it (write the minutes, mark it closed), and say so. `probeRoom` must find it by its recorded herdr session and pane id, not by maître's label and session.
5. **Parking** must skip in-place rooms: parking stops Claude.
6. **History.** `history import` must skip a session that became a room. It skips only folders under `MAITRE_HOME` or the temp dir today, so an adopted session in the user's checkout would be counted in both `history.jsonl` and `outcomes.jsonl`.

## 6. Model, task type and the outcome record

An adopted session was never routed, so it has no task type, no table model and no request.

- `buildCloseLine` writes `via` only as `route` or `hand`; anything else becomes `null`, and `outcome-read.ts` and `stats` file it under "Origin unknown". An adopted room needs its own `via: "adopt"`, and the reader and `stats` must learn it (its own section, like `Opened by hand`). `suggest.ts` counts only `via: "route"`, so it already leaves adopted rooms out.
- `taskType`: `other` with `typeGuessed: true`, or one Haiku classification of the first prompt, as `history import` does (also `typeGuessed: true`). The route did not pick it, so it is never evidence for the table.
- `tableModel: null`.
- `model`: the registry has none. Take it from the transcript's main-chain `assistant` lines (`message.model`, the most frequent, as `summarizeSession` does), and pass the same `--model` on resume. Otherwise the room runs on the user's default model and the record would name the wrong one.
- `createdAt` is the adoption time. The conversation's own start (the transcript's first timestamp) is a separate fact worth keeping (`startedAt`), so durations are not read as room lifetimes.
- `parks`, `wakes`, `blocks`: counted from the adoption on. Blocks before it are not in `events.jsonl`.

## 7. Where a session runs × what works

| Where it runs | How maître finds it | Path A (in place) | Path B (stop + resume) |
|---|---|---|---|
| herdr pane, maître's `maitre` session | registry + `HERDR_PANE_ID`, socket of `maitre` | herdr status + registry + transcript; maître can type into it through herdr | stop: `/exit` through herdr or SIGTERM; resume measured |
| herdr pane, another herdr session | registry + `HERDR_SOCKET_PATH` names it | same sources, via `herdr --session <name>`; `probeRoom` ignores it today | same; the old tab stays as a bare shell |
| tmux or plain terminal | registry + `TMUX` / a pty | registry + transcript only; read-only (maître has no way to type into it) | stop: the user's `/exit`, or SIGTERM by pid; resume measured from herdr originals |
| Claude desktop app | registry `entrypoint: claude-desktop`, parent `claude-desktop`, no TTY | registry + transcript only; read-only | **not verified**: stop through the app; resume of a desktop-like transcript measured; risk of a second Claude from the app |
| IDE extension | not seen | not exercised | not exercised |

## 8. Recommendation: the safest adoption flow

Offer adoption, never do it silently. Default to path B for sessions the user picks. Use path A only as "watched" rooms, read-only.

1. **List.** Read `~/.claude/sessions/*.json`. Keep entries whose pid is alive and whose start time equals `procStart`. Group by `sessionId`: more than one live entry for an id means it already runs twice; show it and adopt nothing for it. Leave out maître's own rooms (`MAITRE_ROOM` in the environment, or a folder under `MAITRE_HOME`) and the session running the adoption.
2. **Show** for each: host (herdr pane, tmux, terminal, desktop app), folder, status, last activity (transcript mtime), and the model from the transcript. Read the transcript only to show that model and a first line the user can recognize.
3. **Wait for rest.** Adopt only a session whose registry status is `idle`, not `busy`, `waiting` or `shell` (a background shell would be lost).
4. **Stop the original, gently.**
   - Terminal or herdr: ask the user to type `/exit`; or, after an explicit yes, send SIGTERM to the pid, after checking its start time against `procStart` once more. Never SIGKILL: it leaves the tool's processes running and a stale registry entry.
   - Desktop app: ask the user to close that session in the app. Do not kill the app's child (not verified).
5. **Confirm it is gone** (rule in §3): `/proc/<pid>` gone or reused, the registry file gone, and no other live entry with that `sessionId`. Wait up to 10 s (SIGTERM measured ≤ 1.75 s); past that, stop and tell the user. Check again right before step 6.
6. **Open the room** in the registry's `cwd`, which must still exist: a new herdr tab, maître's usual command with `--resume <id>` and the session's own `--model`. No worktree, no branch: the record says it does not own the folder (§5).
7. **Verify** with the M3b recipe: a main `SessionStart` with the expected id. On `blocked`:
   - the trust dialog: the user answers (the folder is not maître's);
   - another dialog (the summary or cold-resume question): the user answers, or maître picks "Resume full session as-is" only after reading its exact options on screen.
8. **After.** Keep watching the registry for a second live entry with the same `sessionId` (the desktop app relaunching it). Record the room with `via: "adopt"`. Exclude the session from `history import`.

**Path A, if offered:** a watched room that reads its state from the registry (`busy` / `idle` / `waiting` + kind / `shell`) and steps, questions and last reply from the transcript tail. herdr's status only when it is a herdr pane. No janitor close, no park, no `/exit`, no tab close; `room close` only forgets it. Answering it from the lounge would need a parser for transcript questions and the herdr pane: not designed here.

## Not exercised

- The real Claude desktop app: stopping a session from it, what it does when its child dies, relaunching on the same id, its worktree cleanup, whether its folders are trusted for the CLI. Everything in §4 beyond process info comes from the simulation.
- IDE extension sessions (VS Code, JetBrains).
- The "resume from summary" question and the cold-resume warning on screen, and herdr's status for them (server-side feature flags that were off in the test environment keep the first off).
- SIGTERM mid-tool was run once; SIGHUP (closing a terminal window, the most common real "kill") not at all; a kill during text streaming, during a permission prompt or while a subagent runs.
- A session adopted in place from another herdr session; herdr without its Claude integration (no session id there).
- Codex: nothing measured here; only herdr's side, which is agent-agnostic.
- A plain terminal (no tmux); tmux was run once, for discovery only.
- Resuming in a different folder than the original (covered by the M3b spike: it silently continues in the new folder).
- Old sessions after Claude Code's transcript cleanup (`cleanupPeriodDays` in the test machine's settings), an expired login.
- Remote Control: what happens to the session's `bridgeSessionId` link when the session moves to a room.
- Stability of the registry and transcript formats across Claude Code versions.

## Cleanup

- All spike Claudes ended with `/exit` (or by the kills above), the tmux server stopped by pid and its socket removed, the herdr session `maitre-adopt-spike` stopped and deleted.
- `~/.local/bin/claude` still points to `~/.local/share/claude/versions/2.1.333`.
- `~/.maitre`, port 8737 and the herdr session `maitre` were never used.
- **Leftovers outside the temp dir**, all written by Claude Code itself:
  - 9 throwaway transcripts under `~/.claude/projects/`, one per throwaway session (a1, o2, o3, s4, d1, d2, big, o5, t1), each in its own folder named after the temp path (cut and suffixed with a hash, see §1), plus one `subagents/` folder (a1). Rooms resumed into the same files, so there are no extra ones. The adopt-code tab's Claude never got a prompt and left none;
  - the folder-trust answer for the spike's work folder in `~/.claude.json`;
  - Remote Control registrations for the throwaway sessions (`bridge-session` lines), on the remote side;
  - Claude Code's own caches and counters, and its registry files (removed by Claude Code on exit).
