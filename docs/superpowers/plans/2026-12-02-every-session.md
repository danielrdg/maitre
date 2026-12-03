# M6 · Every Session in the Lounge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A maître plugin for Claude Code (installed once, at user scope, after the user's yes) lets the lounge show every interactive Claude Code session as its own figure on its project's floor, with its subagents. Permission and question prompts raised by those sessions can be answered from the lounge. When the plugin is absent, the lounge still shows each session, read-only and coarse, from Claude Code's session registry.

**Architecture:**
- **Plugin.** `plugin/` (marketplace `.claude-plugin/marketplace.json` at the repo root) holds one POSIX `sh` wrapper for every hook event. The wrapper drops maître's own processes and headless entrypoints before Node starts. It reads the runtime pointer `${XDG_CONFIG_HOME:-$HOME/.config}/maitre/runtime.json` and runs `plugin/hooks/session-hook.mjs` with the recorded Node.
- **Hook.** The hook checks the lounge is alive (`/api/ping`) and then POSTs the trimmed event to `/api/hook`. For `PermissionRequest` only, it long-polls `/api/hook/decision` and prints the decision.
- **Lounge side.** The lounge stamps and stores each line in `state/sessions/<id>/events.jsonl` and folds it with the existing `reduce()` into a `LiveSessions` store, keyed `@<session id>`. The store joins each plugin session to the registry scan (`src/outside.ts`, every 5 s) for liveness, host, add-dirs and the messaging socket. It publishes `RoomState`-shaped views through `LiveRooms`, so SSE, floors and notifications reuse today's paths.
- **Decisions.** A `DecisionBoard` gives each `PermissionRequest` its own prompt id and holds it while the hook polls. It accepts one decision for an open prompt of a live session.
- **Panel actions.** Panel buttons post to `/api/sessions/<id>/answer`, `/open` and `/message`. These are new routes, kept apart from the `/api/rooms/<room>/…` routes.

**Tech Stack:** Node ≥ 20, strict TypeScript, zero runtime dependencies, `node:test` (TS tests compile to `dist/test`; lounge tests are `test/lounge/*.test.mjs`; `npm test` runs both). POSIX `sh` for the plugin wrapper.

**Spec:** `docs/superpowers/specs/2026-12-02-every-session-design.md` (approved 02-12-2026; the `specs/` folder is git-ignored, a copy sits in the worktree). Evidence: `docs/spikes/2026-12-02-answer-any-session.md`, `docs/spikes/2026-12-01-adopt-sessions.md`.

## Base and dependencies

- **Base.** `feat/every-session` is rebased onto `main` **after** `fix/one-figure-per-session` merges. The folder-trust PR (`feat/trust-button`) also lands before. Task 0 checks both.
- **What the one-figure fix brings, and this plan uses by name** (do not duplicate it):
  - `RoomSessions`, `ownState`, `guestKey`, `RoomState.guestOf` and `HookLine.source` (`src/room-state.ts`, `src/events.ts`, `src/live-api.ts`);
  - `source` in the room hook's line;
  - guest figures (`info.guest`, `panel.guest*`) in `live.js`, `panel.js` and `i18n.js`;
  - `LiveRooms.refresh()` sweeping shown keys that contain `~` as vanished guests.
  - **Session keys therefore never contain `~`:** they are `@<session id>`.
  - Tasks that depend on it: **1** (`roomActivity().session` is the room's own session), **2** (the trimming moves with `source`), **5** (`LiveRooms` attach and `knowsSession`), **8** (`live.js`, `panel.js`, `i18n.js`).
- **What the folder-trust PR brings:** `Block.trust`/`folder`, and in `src/notify.ts` a `Shown.choices` of `Map<key, { label, answer }>`. **Task 7** builds on that shape. The new session answer route never goes through `ROOM_PATH` in `src/lounge-reception.ts`.

## Global Constraints

- **Versions and deps.** Node ≥ 20, strict TS, zero runtime dependencies. Claude Code ≥ 2.1.333 (the version measured). The plugin's hook is plain ESM with no import from `dist/`, and imports only files inside `plugin/`. The hook starts fast (< 100 ms typical, spec §3): a `MAITRE_PERF=1`-gated case times ping + POST.
- **Unknown or missing fields degrade, never crash** (spec §3): the hook and `/api/hook` take any extra, missing or wrongly typed field without throwing.
- **Spec values, verbatim:**
  - hook POST connect+response budget **300 ms**;
  - decision wait **up to 590 s**, under a hook `timeout` of **600 s** (PermissionRequest only);
  - registry scan **5 s**;
  - a session's folder is pruned **24 h** after it ends;
  - follow-up wire line `{"type":"user","message":{"role":"user","content":<text>}}` plus `\n`;
  - pointer file `${XDG_CONFIG_HOME:-$HOME/.config}/maitre/runtime.json` holding `{v, node, maitreHome}`;
  - install `claude plugin marketplace add danielrdg/maitre` then `claude plugin install maitre@maitre --scope user`; update `claude plugin update maitre@maitre`;
  - outdated note `update maître's plugin: claude plugin update maitre@maitre`;
  - permission buttons `Yes, this time` / `No`.
- **Protocol.** `HOOK_PROTOCOL = 1` (defined in `src/session-protocol.ts`, re-exported from `src/session-routes.ts`) equals `PROTOCOL` in `plugin/hooks/session-hook.mjs` (a test reads both). `RUNTIME_V = 1` (`src/runtime-pointer.ts`) equals `POINTER_V` in the hook (a test reads both).
- **One value, two copies.** Each constant the hook and the lounge both hold has a parity test that reads the hook's source: `PROTOCOL`/`HOOK_PROTOCOL` (Task 2), the `lounge.json` checks/`readLoungeInfo` (Task 2), `POINTER_V`/`RUNTIME_V` (Task 3), `CAP`/`HOOK_CAPS` (Task 5), `HOLD_MS` (Task 6).
- **Never written by maître:** `~/.claude/settings.json`, `~/.claude.json`, or any other Claude Code config. The plugin is installed only by `claude plugin …` commands that `maitre setup` runs after an explicit yes.
- **Which sessions.** Only entrypoints `cli` and `claude-desktop` are shown or held. Any other value, or none, is dropped by the wrapper **and** refused by the lounge. A prompt id is issued only for a session the registry lists as a live interactive process.
- **Never double.** A process with `MAITRE_ROOM`, `MAITRE_RECEPTION` or `MAITRE_ROUTER` in its environment never reaches `/api/hook`. A session id already folded by a room (own or guest) is dropped by the lounge.
- **Text is text.** All session text is size-capped on the server. The lounge renders it with `textContent`, and notification bodies go through `bodyText` (markup escaped). No route returns HTML.
- **Security.**
  - `/api/hook` and `/api/hook/decision` accept only `auth === 'header'` (the token).
  - Browser routes keep the server's Origin, `x-maitre-request` and cookie rules.
  - A session id is checked with `isSessionId` before it becomes a path, a key or a JSON field.
  - Actions use registry/`/proc` facts only, never a path or pane id sent by a client.
- **Isolation (every test):**
  - temporary `MAITRE_HOME`, `HOME`, `XDG_CONFIG_HOME` and `CLAUDE_CONFIG_DIR`;
  - injected registry dir, `/proc` reader (`fakeProc` / `onlyPids`), runtime pointer path and `lounge.json`;
  - port `0`;
  - never the real `~/.maitre`, `~/.claude`, `~/.config/maitre`, port 8737, the herdr session `maitre` (use `herdrSandbox()`), or a process the test did not start. Kill by PID only.
  - Unix-socket tests use short paths under `os.tmpdir()` (`sun_path` limit).
  - `DISABLE_AUTOUPDATER=1` on any real `claude`. Never set `XDG_DATA_HOME` for a real `claude`.
- **Wall-time tests.** The anti-goal bounds below are ungated and generous (2 000 ms against a 590 s hold). The existing tight ceilings stay behind `MAITRE_PERF=1`.
- **Repo rules.**
  - English in code, docs and commits; comments only where a reader would otherwise break something.
  - Every lounge string has `en` and `pt-BR` entries.
  - Public repo: no employer name, work email, personal name or home path in a committed file. Before each commit, build the pattern from the comma-separated `MAITRE_FORBIDDEN_WORDS` (the controller supplies it at runtime; never write the list down): `re=$(printf '%s' "$MAITRE_FORBIDDEN_WORDS" | sed 's/[][\.*^$+?(){}|]/\\&/g; s/ *, */|/g; s/^|*//; s/|*$//')`. When `$re` is empty, print `forbidden-word check skipped: MAITRE_FORBIDDEN_WORDS is unset` and do not run grep (an empty `grep -E` pattern matches every line). Otherwise `git diff --cached | grep -inE "$re"` prints nothing.
- **Commits.** Conventional messages, the identity already configured in the worktree, and the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage files by name, never `git add -A`.
- **No subagents.** Implementers never dispatch subagents. The worktree has its own `npm ci`.

## Rulings (code vs spec, and spec gaps)

1. **The lounge writes session lines, not the hook.**
   - The spec says sessions get `state/sessions/<id>/events.jsonl` "so the existing reducers, the lounge restart and `maitre status` work unchanged".
   - Code: `EventTail` reads only `state/rooms/*`, and its `isLine` needs a non-empty `room`. The hook only POSTs (it has no file to write when the lounge is down, and must not create one).
   - Ruling: the `/api/hook` handler appends each stamped line, then folds it in memory. The file is read only at boot (replay) and never tailed. Why: one writer, no double apply, and the hook's 300 ms reply needs the fold to be synchronous.
2. **Rotation.**
   - "Same rotation as rooms": room `events.jsonl` has no rotation (the room hook only appends; nothing in `src/` rotates it).
   - Ruling: session files use `appendJsonLine` (`src/jsonl-file.ts`) with `rotateBytes` 1 MiB and one `.1` kept. Replay reads a 256 KiB tail of `events.jsonl.1` and then of `events.jsonl` (as `readJsonLines` does), so a `SessionStart` or `SubagentStart` written before a rotation survives a restart. Why: a desktop session can live for days, and the lounge is the only writer.
3. **`maitre status`.** It is a room-only declaration (`MAITRE_ROOM` required), not a listing. Ruling: unchanged, and not offered to sessions. No session listing is added to the CLI in this milestone.
4. **Prompt text.**
   - The spec says the prompt is not sent because "the lounge never showed it".
   - Code: `RoomState.task` is the first prompt clipped to 120 characters, shown under "DOING", so the stated reason does not hold.
   - Ruling: keep the spec's call. The session hook drops `prompt` from the trimmed line and sends only `synthetic`. A session's task is the registry's `name` (Claude Code's session title), shown with `shownText(…, 120)`. Why: it is the only choice that would send more data than the approved spec allows, so it stays the owner's. **Owner opt-up:** sending the prompt is one line in `plugin/hooks/session-hook.mjs` (keep `trimEvent`'s `prompt`) and changes nothing else.
5. **Who builds the decision JSON.**
   - The POST carries a trimmed `tool_input`, so the lounge can't echo `questions` faithfully.
   - Ruling: the lounge returns `{behavior:'allow'} | {behavior:'deny',message} | {behavior:'answer',label}`. The hook builds `updatedInput` from its own raw `tool_input`, and only when `label` is one of the raw first question's option labels. Otherwise it prints nothing.
6. **When a prompt is answerable.** Only while it is the session's current block (the reducer's pairing by `tool_use_id`) **and** the prompt was opened or polled for within the last 35 s.
   - Spec: the card closes on "the next `PostToolUse`/`PostToolUseFailure`/`Stop`".
   - Why the reducer instead: it pairs by id, so a parallel tool's `PostToolUse` or a subagent's `Stop` does not close the wrong card. The poll rule also covers a lounge restart (replayed prompts read-only) and a SIGKILLed session.
   - The pairing holds only when a `PreToolUse` with the tool's `tool_use_id` came before the `PermissionRequest` (the `PermissionRequest` payload carries no `tool_use_id`, per the spike). A block with no matched id closes on any `PostToolUse`; accepted (the card closes early, nothing is answered wrongly).
   - With two prompts open in one session, the card shows the newer one. The older prompt is closed (`gone`), and its own dialog stays in the session.
7. **Headless.** The spec reads `CLAUDE_CODE_ENTRYPOINT` in the hook. What `claude -p` reports there is unmeasured. Ruling: the wrapper drops anything but `cli` and `claude-desktop`, and the lounge issues a prompt id only when `liveFor()` finds the session live with `hostOf ≠ 'other'`. The lounge also shows a plugin session only once the registry lists it as interactive (checked at once on its first POST, then on every scan), or `SHOW_GRACE_MS` (5 s) after its first line, so a headless run that slips past the wrapper does not flash a figure. Task 10 measures the `-p` value; if it is `cli`, the implementer stops and tells the controller.
8. **IDE sessions.** §1 lists the IDE among the hosts; §5.5 allows only `cli` and `claude-desktop`, and no IDE entrypoint was measured. Ruling: §5.5 wins. IDE sessions are dropped (fail safe), and this is listed as unmappable.
9. **Runtime pointer read by `sh`.**
   - Ruling: `maitre setup` writes it as `JSON.stringify({ v, node, maitreHome }, null, 2)`, keys in that order. It refuses any path that is not absolute or holds `"`, `\` or a control character.
   - The wrapper extracts `node` with `sed -n 's/^  "node": "\(.*\)",$/\1/p'`. It never uses `eval` or `.`/`source`.
   - The Node hook reads the same file with `JSON.parse`.
   - The hook script itself ships inside the plugin (`${CLAUDE_PLUGIN_ROOT}`), so the pointer needs no repo path.
10. **Setup's manifest.** A `write` action counts as "ours" by the `# Managed by maitre setup` line, which JSON cannot hold. Ruling: `write` gains `hash?: true`, which records the file's sha256 in `installed.json` like icon copies. Re-runs and `--uninstall` then treat the pointer by hash.
11. **Consent.** Ruling: `--yes` does **not** install the plugin. Only `--plugin`, or `y` at the interactive question, runs `claude plugin marketplace add`/`install`. `--no-plugin` skips the question. `claude plugin update` runs whenever `claude plugin list` shows `maitre@maitre` (spec §5.5). `--uninstall` never removes the plugin; it prints how to.
12. **Marketplace source.** Ruling: setup uses GitHub `danielrdg/maitre` (§5.5). Until this milestone merges, GitHub has no plugin, so the e2e and the owner's check load the checkout with `--plugin-dir plugin` (e2e) or `claude plugin marketplace add ./` from the checkout (owner, by hand).
13. **Which prompts get buttons.**
   - Permission: any tool except `ExitPlanMode` (it needs `updatedInput`, untested). Choices are "Yes, this time" and "No", with an optional reason sent as the deny `message`. A truncated input gets "No" only. In rooms, only Bash, Edit and Write get buttons, because their answer is matched on screen; a hook answer needs no screen.
   - Question: exactly one question, not `multiSelect`, not hidden, input not truncated. One button per option, no free text (untested in the spike).
   - Anything else is read-only, "answer it in the session".
14. **Notification buttons.** `notify.ts` gives permissions no buttons today (rooms answer by screen). Ruling: session prompts get "Yes, this time"/"No" (no reason field) and the question options, through the same answer function as the panel.
15. **Sub-figures.** Ruling: a session's subagents use today's subagent figures (`<parent>/<agent id>`, state `slot`, same floor, label `<parent label> ↳ <type>`). No new sprite (spec §7 leaves sprites to the builder).
16. **Guests under a room's marker** (one-figure) stay read-only. The `MAITRE_ROOM` gate is the no-double-events guarantee, and those sessions keep writing to the room's file.
17. **Open in app.**
    - Testing `xdg-open claude://…` would touch the owner's real desktop app, which isolation forbids.
    - Ruling: no "Open in app" button ships. The panel says it cannot jump to the conversation on Linux and to switch to the Claude app. The owner's check may try the candidate URL by hand; a button would be a follow-up PR.
    - The PR body must state this downgrade for the owner: spec §2 asks for a best-effort "Open in app", and this milestone ships none, as §5.3's "else no button" allows.
18. **Follow-up delivery.** Ruling: the lounge never claims "delivered". It says the message was "sent as a message from another session", plus "it may be held" in bypass mode or a desktop session. It says "not delivered" only when the socket refuses it (connect error, or a reply line Task 10 records as a refusal).
19. **Liveness without a registry entry.**
    - A plugin session never matched to the registry stays until its `SessionEnd`, or until 30 min without a line while not blocked.
    - A session once matched leaves when its registry entry is no longer live (pid + `procStart`) in two scans in a row (`MISSES_TO_LEAVE = 2`, 10 s). A SIGKILL leftover is not live.
    - A registry file that exists but cannot be read (half-written, or a field of another type) makes its pid's session unknown for that scan: neither a miss nor a sighting.

## Review Focus

1. **The lounge restarts while a hook waits on a decision.** The hook's poll gets a refused connection or `gone`, and it exits 0 silently. The replayed card is read-only. Pinned in Task 2 (`poll refused exits silently`) and Task 6 (`a replayed PermissionRequest is read-only after a restart`).
2. **Two prompts open at once in one session** (parallel tools, or a subagent and the main agent). The newer one is the card. The older one's hook gets `gone`, and a click on it answers 409. Pinned in Task 6.
3. **`lounge.json` names a lounge that is gone:** `pid: 0` after `releaseLounge`, `port: 0`, a dead pid, or a port now held by another program. The hook never sends the token. Pinned in Task 2.
4. **The same session id under two live pids** (a resume of a live session, or the desktop app relaunching it). One figure; it stays while either pid is live. Pinned in Task 1 (`scanOutside: one entry per session id, pids counts the live ones`) and Task 4 (`one missed scan keeps a session; two in a row make it leave`).
5. **A session folder that is not a git repo, is deleted, or whose `git` hangs.** The session goes to the `scratch` floor, and no hook POST waits on git (async, 2 s timeout). Pinned in Task 1 (`placeFor: a git that never answers gives {} within 2 s`) and Task 5 (`the reply comes before any git call finishes`).

---

### Task 0: Base check (no product code)

- [ ] **Step 1:** Once `fix/one-figure-per-session` and `feat/trust-button` are on `main`, run `git fetch origin && git rebase origin/main` in this worktree.
- [ ] **Step 2:** `grep -n "export class RoomSessions\|export function ownState\|guestKey\|guestOf" src/room-state.ts src/live-api.ts` lists all four. `grep -n "source:" hooks/maitre-hook.mjs` shows the `source` field. `grep -n "answer: Record<string, unknown>" src/notify.ts` shows the trust PR's choice shape. If any is missing, stop and tell the controller.
- [ ] **Step 3:** `npm ci && npm test` is green before any change.

### Task 1: Carry over session discovery (`src/outside.ts`) and where a session belongs

**Depends on:** the one-figure fix (`roomActivity(...).session` is the room's own session).

**Files:**
- Create: `src/outside.ts` (from `feat/adopt-sessions` f33a6f7, trimmed), `src/session-place.ts`, `test/outside.test.ts`, `test/outside-fixtures.ts`, `test/fixtures/fake-claude-session.mjs`, `test/session-place.test.ts`
- Modify: `src/worktree.ts` (export the async `gitCommonDir`; the sync `commonDir` shares its path resolution), `src/text.ts` (add `isSessionId`), `src/wake.ts` (import and re-export it), `src/reception.ts` (`MAITRE_RECEPTION: '1'`), `src/router.ts` and `src/minutes.ts` (`MAITRE_ROUTER: '1'`), `test/fixtures/fake-claude-router.mjs` (its env log also keeps `MAITRE_ROUTER` and `MAITRE_RECEPTION`, the f33a6f7 hunk, so the marker assertions can see them), `test/reception.test.ts`, `test/router.test.ts`, `test/minutes.test.ts`
- Add: `docs/spikes/2026-12-02-answer-any-session.md` (untracked today), and `docs/spikes/2026-12-01-adopt-sessions.md` if it is not on `main` (copy from the `docs/spikes-codex-adopt` branch)

**Carry over from f33a6f7:** `readRegistry`, `procReader`, `isClaudeExe`, `hostOf`, `launchFlags`, `transcriptFacts`, `liveFor`, `defaultScanDeps`, the "not maître's" rule, the fixtures and their tests. The marker lines in `reception.ts`/`router.ts`/`minutes.ts` and their test assertions (`router.test.ts:273`, `reception.test.ts:141`, and the `minutes` one).

**Leave behind:** `AdoptHost`, `adoptedOf`, `Adopted`, `via: 'adopt'`, everything in `rooms.ts`, `twice`/`adoptedRooms`, `adoptable`/`reason`/`Reason`, `suggestRoom`, `roomTaken`, `sendSigterm`, `ancestorsOf`/"runs maître", `ScanDeps.self`, `ScanDeps.branch`, the exports of `failedToOpen`/`queuedPosition`, f33a6f7's export of the sync `commonDir` (this task exports the async `gitCommonDir` instead), and every test of those.

**Interfaces:**
- Produces (`src/text.ts`): `isSessionId(s: unknown): s is string`, with the regex `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`.
- Produces (`src/outside.ts`):
  - `type Host = 'desktop' | 'herdr' | 'tmux' | 'terminal' | 'other'`
  - `type OutsideStatus = 'idle' | 'busy' | 'waiting' | 'shell' | 'unknown'`
  - `ENV_NAMES = ['MAITRE_ROOM', 'MAITRE_RECEPTION', 'MAITRE_ROUTER', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE'] as const`
  - `RegistryEntry` gains `messagingSocketPath?: string` (must be absolute, with no control character, else the entry is skipped)
  - `interface OutsideSession { session: string; pid: number; procStart: string; host: Exclude<Host, 'other'>; entrypoint: 'cli' | 'claude-desktop'; cwd: string; addDirs: string[]; status: OutsideStatus; waitingFor?: string; name?: string; model?: string; since?: number; messagingSocket?: string; env: Partial<Record<EnvName, string>>; pids: number }`. `pids` is the count of live entries with that session id.
  - `interface ScanDeps { sessionsDir: string; projectsDir: string; proc: ProcReader; uid: number; home: string; onlyFiles?: (name: string) => boolean }`; `onlyFiles` (default: every file) picks which registry file names are read at all; the others are skipped unread (Task 10 sets it)
  - `readRegistry(dir: string, opts?: { only?: (name: string) => boolean; unreadable?: (pid: number) => void }): RegistryEntry[]`; `unreadable` gets the pid (from the `<pid>.json` name) of each file that passed `only` but could not be stat'd, parsed or typed
  - `interface OutsideScan { sessions: OutsideSession[]; unreadable: number[] }`
  - `scanOutside(env: NodeJS.ProcessEnv, deps: ScanDeps): OutsideScan`: `sessions` has one entry per session id, newest `statusUpdatedAt` first, and the entry shown is the newest live one; `unreadable` lists the pids `readRegistry` reported
  - `liveFor(session: string, deps: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>): { e: RegistryEntry; p: ProcInfo }[]`
  - `findTranscript(projectsDir: string, session: string): string | undefined` (exported)
  - `tailLines(path: string, maxBytes = 256 * 1024): string[]`: the complete lines of the file's last `maxBytes` (the first, partial line dropped); never reads the whole file
  - `transcriptFacts(projectsDir: string, session: string, read?: (path: string) => Iterable<string>): { model?: string }`; `read` defaults to `tailLines` (no more whole-file reads)
  - `ScanDeps` gains `readTranscript?: (path: string) => Iterable<string>`, passed through to `transcriptFacts`, so a test counts reads through `scanOutside`
  - `defaultScanDeps(env): ScanDeps` (same env overrides: `MAITRE_CLAUDE_SESSIONS_DIR`, `MAITRE_PROC_DIR`, `CLAUDE_CONFIG_DIR`)
- Produces (`src/session-place.ts`):
  - `interface Place { project?: string; branch?: string }`
  - `placeFor(cwd: string, addDirs: string[], projects: Pick<Project, 'name' | 'path'>[], env: NodeJS.ProcessEnv): Promise<Place>`
  - `gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv` (= `toolEnv(env)`, exported for the test)
  - `GIT_MS = 2_000`, `PLACE_TTL_MS = 60_000`
- Produces (`src/worktree.ts`): `gitCommonDir(cwd: string, env: NodeJS.ProcessEnv, ms: number): Promise<string | undefined>`, the async twin of the private `commonDir` (same `rev-parse --git-common-dir` and `realpath` of a relative answer, through one shared resolver); `undefined` on any error or timeout.

- [ ] **Step 1: Carry the files over.** Run `git checkout f33a6f7 -- src/outside.ts test/outside.test.ts test/outside-fixtures.ts test/fixtures/fake-claude-session.mjs`. Apply the f33a6f7 hunks for `text.ts`, `wake.ts`, `reception.ts`, `router.ts`, `minutes.ts` and their tests by hand. Then delete what "Leave behind" lists, from the source and the tests.
- [ ] **Step 2: Failing tests** in `test/outside.test.ts`:
  - `scanOutside: one entry per session id, pids counts the live ones`: two live entries with session `dup-1` give one entry in `sessions` with `pids === 2`, and its `pid` is the newer entry's. With either entry's process gone, the session is still listed, with `pids === 1`.
  - `onlyFiles skips every other registry file unread`: with `onlyFiles: (n) => n === '101.json'`, a counting `statSync`/`readFileSync` spy (or a `101.json` beside a `102.json` made unreadable with mode 0) shows `102.json` is never opened; `liveFor` with the same `onlyFiles` skips it too.
  - `a half-written registry file is reported unreadable, not dropped silently`: `202.json` holding `{"sessionId":` gives `unreadable` deep-equal `[202]` and no entry; a valid `201.json` beside it is listed.
  - `tailLines reads only the tail and drops the partial first line`: a 600 KiB file gives lines from its last 256 KiB only, the first complete.
  - `scanOutside: headless and non-interactive entries are never listed`: `entrypoint: 'sdk-cli'`, `kind: 'background'`, and `cli` with `tty: false` are all absent.
  - `scanOutside: messagingSocketPath, waitingFor and the host env are passed through`: `messagingSocket === '/tmp/s/1.sock'`, `waitingFor === 'permission prompt'`, `env.HERDR_PANE_ID === 'p1'`, `env.HERDR_SOCKET_PATH === '/x/sessions/main/herdr.sock'`, `env.TMUX_PANE === '%3'`. A relative `messagingSocketPath` skips the entry.
  - `model from the transcript is read again only when the transcript changes (M2)`: `deps.readTranscript` wraps the default reader with a counter.
    - A transcript with no assistant line is read once.
    - A second scan with the same size and mtime reads 0 more times.
    - After appending an assistant line, the next scan reads it and returns its model.
    - The cache key is `` `${session}:${size}:${mtimeMs}` ``, and hits and misses are both cached (max 256 entries, oldest dropped).
  - Keep the carried tests `readRegistry …`, `liveness …`, `hostOf …`, `isClaudeExe …`, `launchFlags …`, `not maître's: the three markers, a cwd under MAITRE_HOME, an open room's session` (drop its adopted case), `real /proc, isolated …` and `defaultScanDeps …`. Assert the two new env names in `defaultScanDeps`.
- [ ] **Step 3: Failing tests** in `test/session-place.test.ts`. Every git call in a test runs with `{ ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig') }` (M3).
  - `placeFor: a linked worktree of a project belongs to it, with its branch`: `{ project: 'api', branch: 'side' }`.
  - `placeFor: a folder outside every project falls back to the first project among its add-dirs`.
  - `placeFor: no git, a deleted folder, or no match gives {}` (the caller then uses scratch).
  - `placeFor: a git that never answers gives {} within 2 s`: a fake `git` on `PATH` that sleeps 30 s; wall time < 3 000 ms; the fake's pid is killed by PID in `finally`.
  - `gitEnv keeps the test's git isolation and adds maître's tool settings (M3)`: `GIT_CONFIG_NOSYSTEM === '1'`, `GIT_OPTIONAL_LOCKS === '0'`, `GIT_TERMINAL_PROMPT === '0'`.
  - `placeFor caches by cwd for 60 s` (injectable `now`).
  - `gitCommonDir resolves a plain repo and a linked worktree to the main repo's .git`: both give `realpathSync(join(repo, '.git'))`; a folder outside git gives `undefined`. The existing `src/worktree.ts` tests stay green, so the shared resolver did not change the sync path.
- [ ] **Step 4: Run** `npm test`. Expect FAIL on the new tests.
- [ ] **Step 5: Implement.** The carried f33a6f7 code changes shape here; follow the Interfaces above, not f33a6f7:
  - In `scanOutside`, keep the f33a6f7 filter: `isClaudeExe`, same uid, `procStart` match, `hostOf !== 'other'`, not maître's.
  - `scanOutside` returns `OutsideScan`, not f33a6f7's `Scan`. It groups live entries by session id, shows the newest live entry, and sets `pids` to the group's size.
  - Each `OutsideSession` gains `entrypoint`, `addDirs` (from `launchFlags`), `env` (the `ENV_NAMES` read from `/proc/<pid>/environ`), `waitingFor` and `messagingSocket`, none of which f33a6f7 had in this shape.
  - `readRegistry` takes `{ only, unreadable }`; `scanOutside` and `liveFor` pass `deps.onlyFiles` as `only`.
  - `liveFor` returns `{ e, p }[]`, not f33a6f7's `RegistryEntry[]`.
  - `findTranscript` is exported (private in f33a6f7).
  - `transcriptFacts` reads through `tailLines`, never `transcriptLines` from `transcripts.ts` (it throws on big files).
  - `placeFor`:
    - It calls `gitCommonDir(cwd, gitEnv(env), GIT_MS)` from `src/worktree.ts` (no second copy of the `rev-parse` + `realpath` logic) and runs `git symbolic-ref --quiet --short HEAD` the same way: async `execFile` with `timeout: GIT_MS`, `killSignal: 'SIGKILL'`, `env: gitEnv(env)`, `cwd`.
    - A project matches when `realpath(project.path)/.git` equals the realpath of the common dir.
    - The add-dir fallback is the first add-dir that equals a project's path or lies under it. Add-dirs get no branch.
- [ ] **Step 6: Run** `npm test`. Expect PASS. Then break the M2 cache key on purpose (drop the mtime), watch the M2 test fail, and restore it.
- [ ] **Step 7: Commit** `feat: find live Claude Code sessions and where they belong` (spike doc(s) included).

### Task 2: The maître plugin and its session hook

**Depends on:** the one-figure fix (`source` in the trimmed line).

**Files:**
- Create: `.claude-plugin/marketplace.json`, `plugin/.claude-plugin/plugin.json`, `plugin/hooks/hooks.json`, `plugin/hooks/run.sh`, `plugin/hooks/session-hook.mjs`, `plugin/hooks/trim.mjs`, `src/session-protocol.ts` (`export const HOOK_PROTOCOL = 1;`), `test/session-hook.test.ts`, `test/plugin-files.test.ts`
- Modify: `hooks/maitre-hook.mjs` (import `trimEvent` from `../plugin/hooks/trim.mjs`), `src/events.ts` (add `cwd?`, `permission_mode?`, `entrypoint?`, `prompt_id?` to `HookLine`)

**Interfaces:**
- Produces (`plugin/hooks/trim.mjs`): `trimEvent(p: object): object`, and the exported `CAP` table (Task 5's parity test imports it). These are today's `buildLine` fields without `v`/`ts`/`room` (`session`, `event`, `agent_id`, …, `source`, `transcript`, `prompt`, `synthetic`), with the same caps. The room hook becomes `{ v: 1, ts: Date.now(), room, ...trimEvent(p) }`, and `test/hook.test.ts` must stay green unchanged.
- Produces, the hook ↔ lounge contract (Task 5 and Task 6 implement the lounge side):
  - `GET /api/ping` → `{app:'maitre', pid}`. No token is sent.
  - `POST /api/hook`, headers `x-maitre-token`, `content-type: application/json`, body `{ v: 1, line: { ...trimEvent(p) without prompt, cwd, permission_mode, entrypoint } }` (Ruling 4). Replies:
    - `200 {kind:'ok'}`;
    - `200 {kind:'ok', prompt:'<id>'}`;
    - `200 {kind:'ignored'}`;
    - `409 {kind:'outdated', want:<n>}`.
  - `GET /api/hook/decision?session=<id>&prompt=<id>`, header `x-maitre-token`. Replies:
    - `{kind:'wait'}` after a hold of up to 25 s;
    - `{kind:'gone'}`;
    - `{kind:'decision', decision: {behavior:'allow'} | {behavior:'deny', message:string} | {behavior:'answer', label:string}}`.
- Produces: the hook's stdout, exactly one of the three shapes below, else nothing:
  - allow: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`
  - deny: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"<message>"}}}`
  - answer: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{...<raw tool_input>,"answers":{"<raw questions[0].question>":"<label>"}}}}}`. Only when `tool_name === 'AskUserQuestion'`, the raw input has exactly one question, and `label` is one of its option labels. `allow` and `deny` only when `tool_name !== 'AskUserQuestion'`.
- Constants in `session-hook.mjs`:
  - `PROTOCOL = 1`, `POINTER_V = 1`, `POST_MS = 300` (ping + POST share it), `HOLD_MS = 25_000`, `POLL_MS = HOLD_MS + 5_000` (socket timeout per poll), `WAIT_MS = 590_000`;
  - `pointerPath(env)`: `<XDG_CONFIG_HOME>/maitre/runtime.json` when `XDG_CONFIG_HOME` is absolute, else `<HOME>/.config/maitre/runtime.json`, the same rule as `run.sh` and Task 3's `runtimeFile`;
  - `MAITRE_SESSION_HOOK_WAIT_MS` may only **lower** `WAIT_MS` (test knob).

**Files' content that is decided here:**
- `.claude-plugin/marketplace.json`: `{"name":"maitre","owner":{"name":"maitre"},"plugins":[{"name":"maitre","source":"./plugin","description":"Shows every Claude Code session in the maître lounge and answers its prompts from there."}]}`.
- `plugin/.claude-plugin/plugin.json`: `{"name":"maitre","version":"0.1.0","description":"…same…"}`.
- `plugin/hooks/hooks.json`:
  - one entry per name in `HOOK_EVENTS` (`src/events.ts`), each `{"type":"command","command":"sh \"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh\"","timeout":T}`;
  - `T = 600` for `PermissionRequest`, `10` for every other event;
  - `"matcher":"*"` on `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`.
- `plugin/hooks/run.sh` (POSIX `sh`, `set -u` only). In order:
  1. if `${MAITRE_ROOM-}${MAITRE_RECEPTION-}${MAITRE_ROUTER-}` is non-empty, drain stdin (`cat >/dev/null`) and `exit 0`;
  2. unless `${CLAUDE_CODE_ENTRYPOINT-}` is `cli` or `claude-desktop`, drain and `exit 0`;
  3. `case "${XDG_CONFIG_HOME-}" in /*) cfg="$XDG_CONFIG_HOME" ;; *) cfg="${HOME-}/.config" ;; esac; ptr="$cfg/maitre/runtime.json"` (a relative or empty `XDG_CONFIG_HOME` is ignored, as `runtimeFile` does); if missing, drain and `exit 0`;
  4. `node=$(sed -n 's/^  "node": "\(.*\)",$/\1/p' "$ptr")`; unless `[ -x "$node" ]`, drain and `exit 0`;
  5. `exec "$node" "$(dirname "$0")/session-hook.mjs"`.
- `session-hook.mjs`, in order:
  1. read stdin whole;
  2. `SIGTERM` → `process.exit(0)` with no output;
  3. read the pointer at `pointerPath(process.env)` with `JSON.parse`; require `v === POINTER_V` and an absolute `maitreHome`;
  4. read `<maitreHome>/lounge.json` with the same checks as `readLoungeInfo` (a copy, pinned by a parity test); additionally `port > 0` and `pid > 0` and `process.kill(pid, 0)` succeeds;
  5. `GET /api/ping` must answer `{app:'maitre', pid}` with that pid; only then POST;
  6. for `PermissionRequest` with a `prompt` in the reply, poll until a decision, `gone`, an error, a non-200 reply, or `WAIT_MS` since start;
  7. every failure is `exit 0` with no output.

- [ ] **Step 1: Failing tests** in `test/plugin-files.test.ts`:
  - `marketplace and plugin manifests name maitre and point at ./plugin`.
  - `hooks.json has every HOOK_EVENTS entry, the wrapper command, 600 s on PermissionRequest and 10 s elsewhere`.
  - `the hook's PROTOCOL equals HOOK_PROTOCOL`: read `session-hook.mjs` with `/const PROTOCOL = (\d+);/` and compare with `HOOK_PROTOCOL`. Until Task 5 creates it, the constant is imported from `src/session-protocol.ts`, which exports `HOOK_PROTOCOL = 1`; Task 5 re-exports it from `session-routes.ts`.
  - `run.sh is POSIX`: `sh -n plugin/hooks/run.sh` exits 0. If `checkbashisms` is on `PATH`, it also exits 0; otherwise that part is skipped.
- [ ] **Step 2: Failing tests** in `test/session-hook.test.ts`.
  - **Harness.** `runHook(payload, env)` spawns `sh plugin/hooks/run.sh` with `{ PATH, HOME: tmp, XDG_CONFIG_HOME: tmp/cfg, CLAUDE_CODE_ENTRYPOINT: 'cli', ...env }` and returns `{status, stdout, stderr, ms}`.
  - `fakeLounge(script)` is an `http.createServer` on port 0. It answers `/api/ping`, `/api/hook` and `/api/hook/decision` from `script` and records each request (method, path, headers, body). `writePointer(tmp, node = process.execPath)` and `writeLoungeJson(home, port, pid = process.pid)` set up the files.
  - Anti-goals, each asserting `status 0`, `stdout ''`, `stderr ''` and `ms < 2000`:
    - `lounge down: PermissionRequest exits at once` (lounge.json names a closed port).
    - `lounge accepts but never answers: exits within the 300 ms budget`: a `net.Server` that never writes; assert `ms < 2000`.
    - `released lounge (pid 0), port 0, dead pid: no request is sent and no token leaves`: zero requests recorded.
    - `a port held by another program: ping fails and the token is never sent`: a server answering `{app:'other'}`; no request carries `x-maitre-token`.
    - `maître's own processes never reach the lounge`: `MAITRE_ROOM=r1`, `MAITRE_RECEPTION=1`, `MAITRE_ROUTER=1`, each gives zero requests.
    - `headless entrypoints are never held`: `CLAUDE_CODE_ENTRYPOINT` set to `sdk-cli`, `sdk-ts`, `claude-vscode`, `''` or unset gives zero requests on a PermissionRequest payload.
    - `no pointer, or a pointer whose node is missing: exits without Node` (zero requests).
    - `garbage degrades: invalid JSON on stdin, a payload with no session_id, and HOME unset all exit 0 silently` (`run.sh` uses `${HOME-}`, never a bare `$HOME`, under `set -u`).
  - Pointer path and parity:
    - `run.sh and the hook ignore a relative XDG_CONFIG_HOME`: for `XDG_CONFIG_HOME` absolute, relative (`cfg`), empty and unset, a pointer written only at the expected path (`<XDG>/maitre/runtime.json` when absolute, else `<HOME>/.config/maitre/runtime.json`) is found (a request reaches the fake lounge), and a pointer under the relative `cfg` is never read. Task 3 repeats the four cases against `runtimeFile`.
    - `the hook's lounge.json checks agree with readLoungeInfo`: one table of `lounge.json` contents (valid; missing token; port as string; port 0; pid 0; extra field; not JSON). For each row, the hook sends a request exactly when `readLoungeInfo` accepts it and its `port > 0` and `pid > 0`.
  - Behaviour:
    - `every event POSTs the trimmed line with cwd, permission_mode and entrypoint, and v 1`: body `v === 1`, `line.event === 'Stop'`, `line.cwd`, `line.permission_mode === 'default'`, `line.entrypoint === 'cli'`, `line.last_message` clipped to ≤ 500 chars; no poll.
    - `a prompt is never sent; synthetic is`: a `UserPromptSubmit` line has no `prompt` key and `synthetic === false`.
    - `allow prints the exact allow JSON`.
    - `deny prints the exact deny JSON with the message`.
    - `answer echoes the raw questions and adds answers`: `JSON.parse(stdout).hookSpecificOutput.decision.updatedInput` deep-equals `{ ...rawInput, answers: { [rawInput.questions[0].question]: 'Verde' } }`. The raw input has a 5 000-char description, so it is longer than the trimmed line.
    - `answer with a label not among the raw options prints nothing`.
    - `allow for AskUserQuestion, or answer for Bash, prints nothing`.
    - `gone prints nothing and stops polling`.
    - `poll refused (lounge gone mid-wait) exits silently`.
    - `the wait ends silently at its deadline`: `MAITRE_SESSION_HOOK_WAIT_MS=300`, the lounge always replies `wait`; `ms < 2000`, no output.
    - `SIGTERM while polling exits 0 with no output`.
    - `outdated (409) exits at once without polling`.
    - `ping + POST start fast` (`MAITRE_PERF=1` only): median of 10 `Stop` runs < 100 ms.
- [ ] **Step 3: Run** `npm test`. Expect FAIL.
- [ ] **Step 4: Implement** the files above. Move `CAP`, `fit`, `clip` and friends into `trim.mjs` unchanged. `session-hook.mjs` adds `cwd` (`CAP.path`), `permission_mode` (`CAP.id`) and `entrypoint` (from `process.env.CLAUDE_CODE_ENTRYPOINT`, `CAP.id`).
- [ ] **Step 5: Run** `npm test`, including `test/hook.test.ts` unchanged. Expect PASS. Then break `run.sh`'s `MAITRE_ROOM` line on purpose, watch `maître's own processes …` fail, and restore it.
- [ ] **Step 6: Verify the manifests with the real CLI, isolated** (read-only for the user):
  - Record `readlink -f "$(command -v claude)"` first.
  - Then, with `T=$(mktemp -d)`, run each of these with the full env `env -i PATH="$PATH" HOME="$T/home" CLAUDE_CONFIG_DIR="$T/cfg" DISABLE_AUTOUPDATER=1`: `claude plugin marketplace add ./`, then `claude plugin install maitre@maitre --scope user`, then `claude plugin list`. Never set `XDG_DATA_HOME`.
  - Check the `readlink` is unchanged afterwards, then `rm -rf "$T"`.
  - Record the exact output lines (the `claude plugin list` format that Task 3's probe parses) in the commit message body.
  - If the CLI refuses a field, fix the manifest to what it accepts, and re-run Step 1's manifest test against the accepted shape.
  - Skip this step when `claude` is absent, and say so.
- [ ] **Step 7: Commit** `feat(plugin): a Claude Code plugin that hands every session's events to the lounge`.

### Task 3: Runtime pointer and the plugin offer in setup

**Files:**
- Create: `src/runtime-pointer.ts`, `test/runtime-pointer.test.ts`
- Modify: `src/setup.ts`, `src/cli.ts` (`HELP` text for the new flags), `setup` (usage comment), `test/setup.test.ts` (`sandbox()` fakes `claude` with the existing `test/fixtures/fake-bin.mjs`; existing `Probe` literals gain `claudePlugins`)

**Interfaces:**
- Produces (`src/runtime-pointer.ts`):
  - `RUNTIME_V = 1`
  - `runtimeFile(env: NodeJS.ProcessEnv): string`, which is `join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'maitre', 'runtime.json')`; a relative `XDG_CONFIG_HOME` is ignored, per the XDG spec
  - `runtimeContent(node: string, maitreHome: string): string`, which throws `cannot write the runtime pointer: <path> …` on a non-absolute path or one with `"`, `\` or `[\x00-\x1f\x7f]`
- Produces (`src/setup.ts`):
  - `SetupOptions` gains `plugin: 'ask' | 'yes' | 'no'` (`--plugin` → `'yes'`, `--no-plugin` → `'no'`, default `'ask'`)
  - `Action` `write` gains `hash?: true`; `run` gains `optional?: string` (on failure, print `maitre: <argv> failed; <optional>` and go on)
  - `Probe` gains `claudePlugins(): string | undefined` (stdout of `claude plugin list`, `TOOL_MS`)
  - `planSetup(opts, env, probe, answer?: boolean)`: `answer` is the interactive reply, asked in `runSetup` only when `opts.plugin === 'ask'`, stdin and stdout are TTYs, and the plugin is not installed
  - `PLUGIN_ID = 'maitre@maitre'`, `MARKETPLACE = 'danielrdg/maitre'`
  - Prompt text: `Install maître's Claude Code plugin? It shows every Claude Code session you start from now on in the lounge, and lets you answer its prompts there. It runs: claude plugin marketplace add danielrdg/maitre, claude plugin install maitre@maitre --scope user [y/N] `

- [ ] **Step 1: Failing tests** in `test/runtime-pointer.test.ts`:
  - `runtimeFile honours XDG_CONFIG_HOME, falls back to HOME/.config, ignores a relative XDG_CONFIG_HOME`.
  - `runtimeContent is pretty JSON with v, node, maitreHome in that order`.
  - `runtimeContent refuses a quote, a backslash, a newline and a relative path`.
  - `the wrapper's sed reads node back, spaces included`: write the content to a temp file. Run `sh -c 'sed -n …' ` with the exact sed from Task 2 on it, and compare with a node path holding a space.
  - `runtimeFile names the path run.sh and the hook read`: for `XDG_CONFIG_HOME` absolute, relative, empty and unset, a pointer written with `runtimeContent` at `runtimeFile(env)` makes Task 2's `runHook` reach a fake lounge.
  - `the hook's POINTER_V equals RUNTIME_V`: read `plugin/hooks/session-hook.mjs` with `/const POINTER_V = (\d+);/` and compare.
- [ ] **Step 2: Failing tests** in `test/setup.test.ts`, using its existing `sandbox()`. The sandbox gains a fake `claude` through its own `fake()` helper: `fake('claude', FAKE_BIN, [logs, 'claude'])`, with `FAKE_BIN` = `test/fixtures/fake-bin.mjs` (argv logged to `logs/claude.log`, stdout from `logs/claude.stdout`, exit code from `logs/claude.exit`). `sandbox({ claude: false })` leaves it off `PATH`. `Box.calls` accepts `'claude'`. The existing `Probe` literals in the file gain `claudePlugins: () => undefined`.
  - `setup writes the runtime pointer with its hash in installed.json`: the file under the sandbox `XDG_CONFIG_HOME` has mode 0600; the manifest entry has `sha256`.
  - `a second setup rewrites its own pointer; one changed by hand is left with a note`.
  - `--uninstall removes an unchanged pointer, keeps a changed one, and never runs claude plugin uninstall`: the fake `claude` log has no `uninstall`; the output has `claude plugin uninstall maitre@maitre`.
  - `--plugin runs marketplace add, then install at user scope`: fake `claude` calls are `['plugin','marketplace','add','danielrdg/maitre']` then `['plugin','install','maitre@maitre','--scope','user']`.
  - `--yes alone never installs the plugin`: no `install`/`marketplace` call.
  - `--no-plugin never asks and never installs`.
  - `an installed plugin is updated on every setup`: `claude plugin list` prints a line with `maitre@maitre`, and the calls include `['plugin','update','maitre@maitre']`, with or without `--plugin`.
  - `no claude on PATH: a note with the two commands, setup still succeeds`.
  - `a failing plugin command does not fail setup`: fake `claude` exits 1; setup exits 0 and prints `maitre: claude plugin install … failed;`.
  - `--dry-run lists the plugin commands and writes nothing`.
  - `nothing under ~/.claude or ~/.claude.json is written`: snapshot the sandbox home before and after; only `.config/maitre/runtime.json` and setup's known files differ.
- [ ] **Step 3: Run** `npm test`. Expect FAIL.
- [ ] **Step 4: Implement.**
  - `planSetup` appends the pointer `write` (`mode 0o600`, `hash: true`), then the plugin actions as `run` with `optional: 'install it later with: claude plugin marketplace add danielrdg/maitre && claude plugin install maitre@maitre --scope user'`.
  - `planUninstall` adds the note `kept maître's Claude Code plugin; remove it with: claude plugin uninstall maitre@maitre` when `claude plugin list` shows it.
  - `parseSetupArgs` learns `--plugin`/`--no-plugin`, and the usage string names them.
- [ ] **Step 5: Run** `npm test`. Expect PASS.
- [ ] **Step 6: Commit** `feat(setup): the runtime pointer, and the plugin offered with the user's yes`.

### Task 4: The session store

**Depends on:** the one-figure fix and the folder-trust PR (both change `src/room-state.ts`; add to the merged file).

**Files:**
- Create: `src/sessions.ts`, `src/session-files.ts`, `test/sessions.test.ts`, `test/session-files.test.ts`
- Modify: `src/room-state.ts` (three small additions), `test/room-state.test.ts`

**Interfaces:**
- Consumes: `reduce`, `shownBlock`, `modelKey` (`room-state.ts`); `OutsideSession`, `OutsideScan`, `findTranscript` (Task 1); `Place`, `placeFor` (Task 1); `appendJsonLine` (`jsonl-file.ts`); `transcriptStamp`, `transcriptTurns` (`minutes.ts`); `shownText` (`pending.ts`).
- Produces (`src/room-state.ts`):
  - `Block.promptId?: string`, copied by `reduce` from `ev.prompt_id` on `PermissionRequest`;
  - `Block.truncated` is now also set on a question block when `ev.input_truncated === true` (room panels ignore it for questions);
  - `RoomState.outside?: OutsideInfo`;
  - `interface OutsideInfo { host: 'desktop' | 'herdr' | 'tmux' | 'terminal' | 'unknown'; plugin: boolean; label: string; folder: string; open?: 'herdr' | 'tmux'; message?: true; mayHold?: true; outdated?: true }`;
  - `dropBlock(s: RoomState, ts: number, denied: boolean): RoomState`, which keeps the reducer's private bookkeeping (spread) and clears the block. `main` is `s.block?.agentId === undefined`. The state is `'smoke'` when `waitingOn` is set; else `prUrl ? 'whisky' : 'ready'` for a denied main block; else `'work'` (an allow, or any subagent's block, denied or not).
- Produces (`src/session-files.ts`):
  - `sessionsStateDir(env): string`, which is `join(maitreHome(env), 'state', 'sessions')`
  - `sessionEventsFile(session: string, env): string`, which throws `invalid session id` unless `isSessionId`
  - `appendSessionLine(line: HookLine, env): void`, using `appendJsonLine` with `rotateBytes: 1024 * 1024`, `writeLineBytes: 64 * 1024`
  - `replaySessions(env, apply: (line: HookLine) => void): number`. It reads only directories whose name passes `isSessionId` and that `lstat` shows as real directories. For each, it reads a 256 KiB tail of `events.jsonl.1` (when present) and then of `events.jsonl`, through `readJsonLines`, and applies lines whose `room === sessionKey(session)`, oldest first (Ruling 2).
  - `pruneSessions(env, live: (session: string) => boolean, now: number): string[]`. It removes a session's directory when `events.jsonl` is older than `PRUNE_AFTER_MS = 24 * 3_600_000` and the session is not live, and never follows a symlink.
- Produces (`src/sessions.ts`):
  - `sessionKey(session: string): string`, which is `` `@${session}` ``
  - `ENTRYPOINTS = ['cli', 'claude-desktop'] as const`
  - `NO_REGISTRY_MS = 30 * 60_000`
  - `MISSES_TO_LEAVE = 2` (two 5 s scans in a row, Ruling 19)
  - `SHOW_GRACE_MS = 5_000` (Ruling 7)
  - `MAX_SESSIONS = 200` (newer sessions beyond it are ignored, with `warnOnce`)

```ts
export interface SessionsDeps {
  now?: () => number;
  place?: (cwd: string, addDirs: string[]) => Promise<Place>;          // default: placeFor with readIndex(env)
  isRoomSession?: (session: string) => boolean;                       // Task 5: LiveRooms.knowsSession
  openPrompt?: (session: string, prompt: string) => boolean;          // Task 6: board.isOpen; default () => false
  promptGone?: (session: string, prompt: string) => void;             // Task 6: board.close
  sessionGone?: (session: string) => void;                            // Task 6: board.closeSession; called once when a session leaves
  interactive?: (session: string) => boolean;                         // Task 5: interactive(session, scan); default () => false
  actions?: (f: OutsideSession) => Pick<OutsideInfo, 'open' | 'message'>; // Task 9; default () => ({})
  lastReply?: (session: string) => string | undefined;                // default: findTranscript + transcriptTurns tail, cached by transcriptStamp
}
export class LiveSessions {
  constructor(env: NodeJS.ProcessEnv, deps?: SessionsDeps);
  apply(line: HookLine, opts?: { replay?: true }): void;   // a plugin line; drops room sessions and unknown entrypoints
  scanned(scan: OutsideScan): void;                         // registry facts; liveness; coarse state for sessions with no plugin line
  outdated(session: string): void;
  answered(session: string, prompt: string, denied: boolean): void;
  live(session: string): boolean;
  block(session: string): Block | undefined;                // the reducer's raw block, promptId included
  facts(session: string): OutsideSession | undefined;
  view(session: string): RoomState | undefined;
  states(): RoomState[];                                    // live views, sorted by key
  on(fn: (s: RoomState) => void): () => void;               // every changed view, the leaving one as state 'exit'
}
```

**View rules:**
- A plugin session is shown (in `states()`, `view()` and `on`) only once it is known interactive: `interactive(session)` is true at its first line, or a scan has listed it, or `SHOW_GRACE_MS` has passed since its first line (checked on each `apply` and `scanned`). Before that it is folded but hidden, and no `exit` is emitted if it ends hidden (Ruling 7).
- `room = sessionKey(session)` and `session = id`.
- With plugin lines, the view is the reducer's state with its block through `shownBlock`. `promptId` is kept only when `openPrompt(session, promptId)` is true.
- With none, it is the coarse state:
  - `busy`, `shell` and `unknown` show as `work`; `idle` shows as `ready`;
  - `waiting` shows as `blocked`, with block `{ kind: waitingFor === 'permission prompt' ? 'permission' : 'question', tool: '', detail: '' }`;
  - `task = shownText(name ?? '', 120)`; `reply = lastReply(session)` clipped to 500; `model = modelKey(model)`.
- For every session, plugin or not, an empty reducer `task` is filled with the registry's `name` (Ruling 4).
- `kind`/`project`/`branch` come from the place. With no place yet the view has no `kind` and waits in the lobby; with an empty place, `kind: 'scratch'`.
- `outside`:
  - `host` is the registry's, else `claude-desktop` → `desktop`, else `unknown`;
  - `label` is the registry's `name`, else `basename(cwd)`, else the first 8 characters of the id, through `shownText(…, 40)`;
  - `folder` is the cwd with `~` for the home, through `shownText(…, 80)`;
  - `mayHold` is set when `permission_mode === 'bypassPermissions'` or the host is `desktop`.

**Liveness rules (`scanned`):**
- A session found live is updated, and its miss count resets to 0.
- A session once found and now absent from `scan.sessions` gets one miss, unless its last seen pid is in `scan.unreadable` (unknown: the count neither grows nor resets). At `MISSES_TO_LEAVE` misses in a row it leaves: `promptGone` for its open prompt, `sessionGone(session)`, then `exit`.
- A plugin session never found leaves after `NO_REGISTRY_MS` without a line, unless it is blocked.
- `SessionEnd` makes it leave at once (same `promptGone`, `sessionGone`, `exit`).
- A plugin session whose registry status was seen `waiting` after its block opened, and is now anything else, gets `dropBlock` and `promptGone`.
- `pids > 1` changes nothing: one figure (Task 1 already folds the pids into one entry).

- [ ] **Step 1: Failing tests** in `test/room-state.test.ts`:
  - `PermissionRequest copies prompt_id onto the block; a room line has none`.
  - `a question block from a truncated input is marked truncated`.
  - `dropBlock: a main denial goes to ready, an allow back to work, a waitingOn keeps smoke`.
  - `dropBlock: a denied subagent block goes back to work`: a block with `agentId: 'a1'`, `denied: true` gives `'work'`; with `prUrl` set it is still `'work'`.
- [ ] **Step 2: Failing tests** in `test/sessions.test.ts`. The fake `place` resolves `{ project: 'api' }` for `/w/api…` and `{}` otherwise; injected `now`; `interactive: () => true` unless a case says otherwise, so figures show at their first line.
  - `one figure per session id: two sessions in one folder are two keys`: `states().map(s => s.room)` deep-equals `['@s-a', '@s-b']`, both `project: 'api'`.
  - `subagents attach to their own session only`: `SubagentStart a1` on `s-a` and `a2` on `s-b`; `view('s-a').subagents.map(s => s.id)` deep-equals `['a1']`. A subagent PermissionRequest on `s-b` blocks `s-b` with `block.agentId === 'a2'`, and `s-a` is not blocked.
  - `a room's session is dropped`: `isRoomSession: (s) => s === 'room-own'`; applying its lines gives `view('room-own') === undefined`.
  - `an unknown entrypoint is dropped`: `entrypoint: 'sdk-cli'` gives no view.
  - `a folder with no project waits in the lobby, then lands on scratch`: before `place` resolves, `kind === undefined`; after, `kind === 'scratch'`.
  - `one missed scan keeps a session; two in a row make it leave` (Review Focus 4, Ruling 19): after `scanned({ sessions: [s-a], unreadable: [] })`, one scan without `s-a` keeps the view and emits no `exit`; a scan with it again resets the count; two scans in a row without it emit `exit` once and call `promptGone` and `sessionGone('s-a')`.
  - `an unreadable registry file is not a miss`: `s-a` seen with pid 101, then three scans with `sessions: []` and `unreadable: [101]` keep it; two more with `unreadable: []` make it leave.
  - `a plugin session shows once the registry lists it, or after 5 s` (Ruling 7): with `interactive: () => false`, a `SessionStart` gives no view and no emit; a `scanned` listing it shows it; a second session never listed shows once `now` passes `SHOW_GRACE_MS` and the next `scanned` or `apply` runs; a session that ends while hidden emits nothing.
  - `a session without plugin lines shows the registry's coarse state`: `waiting`/`permission prompt` gives `state 'blocked'`, `block.kind 'permission'`, `block.tool ''`, no `promptId`, and `outside.plugin === false`.
  - `SessionEnd makes it leave at once, a vanished registry entry after two scans (exit is emitted once, sessionGone is called once)`.
  - `a session never seen in the registry leaves after 30 quiet minutes, never while blocked`.
  - `registry leaving waiting closes the card`: block with `promptId 'p1'` then a scan with `waiting`, then one with `busy`. `promptGone` is called with `('s-a','p1')` and the view is no longer blocked.
  - `promptId is shown only while openPrompt says so`.
  - `a replayed PermissionRequest is read-only` (no `openPrompt` → no `promptId`).
  - `outdated marks the view` (`outside.outdated === true`).
  - `labels and folders are shown text`: a registry `name` with `‮` and 60 chars is filtered and clipped to 40.
- [ ] **Step 3: Failing tests** in `test/session-files.test.ts`:
  - `appendSessionLine writes 0600 under state/sessions/<id> and rotates past 1 MiB`.
  - `a session id that is not one never becomes a path`: `sessionEventsFile('../x')`, `'a/b'`, `''` and `'-rf'` throw. A directory named `..x` or a symlinked directory under `state/sessions` is skipped by `replaySessions` and never removed by `pruneSessions`.
  - `replaySessions applies a 256 KiB tail per session`.
  - `replaySessions reads the rotated .1 before the current file` (Ruling 2): `SessionStart` and `SubagentStart a1` only in `events.jsonl.1`, a `Stop` in `events.jsonl`; the applied events are in that order, and a `LiveSessions` fed by them has `a1` among its subagents.
  - `pruneSessions removes only sessions ended over 24 h ago`: a live one older than 24 h stays; a dead one 23 h old stays; a dead one 25 h old goes.
- [ ] **Step 4: Run** `npm test`. Expect FAIL.
- [ ] **Step 5: Implement.** `apply` keeps per-session the reducer's own return values (as `LiveRooms` does), and calls `promptGone(session, old)` whenever the raw block's `promptId` changes away from `old`. `place` is called once per new `cwd`, and its result emits again.
- [ ] **Step 6: Run** `npm test`. Expect PASS.
- [ ] **Step 7: Commit** `feat(lounge): a store of every live Claude Code session`.

### Task 5: The hook API, and sessions in the live lounge

**Depends on:** the one-figure fix (`LiveRooms` internals: `sessions`, `shown`, the `~` sweep in `refresh()`).

**Files:**
- Create: `src/session-routes.ts`, `test/session-routes.test.ts`
- Modify: `src/live-api.ts`, `src/cli.ts` (serve wiring), `test/live-api.test.ts`

**Interfaces:**
- Consumes: `LiveSessions`, `appendSessionLine`, `replaySessions`, `pruneSessions`, `sessionKey`, `SHOW_GRACE_MS` (Task 4); `scanOutside`, `defaultScanDeps`, `liveFor`, `hostOf` (Task 1); `HOOK_EVENTS` (`events.ts`); `CAP` (`plugin/hooks/trim.mjs`, test only).
- Produces (`src/session-routes.ts`):
  - `HOOK_PROTOCOL = 1`, re-exported from `src/session-protocol.ts`
  - `HOOK_BODY_MAX = 32 * 1024`
  - `HOOK_CAPS`: the lounge's copy of `trim.mjs`'s `CAP` table, used to re-cap every string (pinned by a parity test)
  - `interface SessionRouteDeps { sessions: LiveSessions; env: NodeJS.ProcessEnv; now?: () => number; scan?: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>; board?: DecisionBoard }` (`board` arrives in Task 6)
  - `sessionRoutes(deps: SessionRouteDeps): (req, res, url, auth?) => boolean`
  - `hookLine(body: unknown, now: number): HookLine | 'outdated' | string`, which returns an error message as a string
  - `interactive(session: string, scan): boolean`, which is `liveFor(...)` non-empty and every `hostOf ≠ 'other'`
- Produces (`src/live-api.ts`):
  - `LiveRooms.attach(source: { states(): RoomState[]; on(fn: (s: RoomState) => void): () => void }): () => void`. Sessions' views go through `emit` (so `shown`, floors and listeners see them), and `snapshot()` appends `source.states()`. `refresh()`'s guest sweep skips keys that start with `@`.
  - `LiveRooms.knowsSession(session: string): boolean`: true when any room's `RoomSessions.own?.session` equals it, or `others.has` it.
  - `forTicks(r: RoomState): boolean`, which is `r.outside === undefined`; the cli's ticks subscription uses it.
- Produces (`src/cli.ts`, serve), in this order:
  1. build `LiveSessions` (with `isRoomSession: (s) => rooms.knowsSession(s)` and `interactive: (s) => interactive(s, scanDeps)`);
  2. after `tail.start()` (so the rooms' own sessions are known to `knowsSession` before any replayed line is judged), run `replaySessions`, then `rooms.attach(sessions)`;
  3. route `(req,res,url,auth) => sessionRoutes(...)(req,res,url,auth) || liveRoutes(...)(req,res,url,auth)`;
  4. one scan at once, `sessions.scanned(scanOutside(env, scanDeps))` inside `try`, then the same every 5 s (`setInterval`, `unref`);
  5. `pruneSessions` only after that first scan (so a live session idle over 24 h is known live), then every hour;
  6. the ticks subscription becomes `rooms.on((r) => { if (forTicks(r)) t.roomUpdate(r); })`;
  7. on stop, clear both intervals.

**`/api/hook` rules, in order:**
1. `POST` only.
2. `auth === 'header'`, else 403.
3. `content-type: application/json`, body ≤ `HOOK_BODY_MAX` (else 413).
4. `v !== HOOK_PROTOCOL` → `sessions.outdated(session)` when the session is valid, and `409 {kind:'outdated', want: 1}`.
5. `line.session` must pass `isSessionId`, and `line.event` must be one of `HOOK_EVENTS` (`src/events.ts`), the only names the hook sends; else 400. A `Maitre*` or any other name is refused.
6. `entrypoint ∉ ENTRYPOINTS` → `200 {kind:'ignored'}`.
7. `knowsSession` → `200 {kind:'ignored'}`.
8. Build the `HookLine` from whitelisted fields only:
   - `event`, `session`, `agent_id`, `agent_type`, `tool`, `tool_use_id`, `input`, `input_truncated`, `response{agentId,resolvedModel,stdout,answers,is_error}`, `notification_type`, `message`, `last_message`, `background_running`, `model`, `source`, `transcript`, `prompt`, `synthetic`, `cwd`, `permission_mode`, `entrypoint`;
   - each with its type checked and its string re-capped with `HOOK_CAPS`;
   - `ts` is the lounge's clock; `room = sessionKey(session)`; `v: 1`.
9. Only for `PermissionRequest` and when `interactive(session)`: `prompt_id = randomBytes(12).toString('base64url')`, plus `board?.open(session, prompt_id)`.
10. `appendSessionLine` (a failure only warns), `sessions.apply(line)`, then reply `200 {kind:'ok', prompt?}`.

- [ ] **Step 1: Failing tests** in `test/session-routes.test.ts`, with a real `startLoungeServer` on port 0, a temp `MAITRE_HOME`, `fakeProc` and a temp registry:
  - `/api/hook needs the token header: a cookie, a key or a browser request is 403`.
  - `a wrong protocol answers 409 outdated and marks the session`.
  - `a line becomes a figure and a file line`: with a live `cli` registry entry for the session (so `interactive` is true at the first line), `snapshot()` holds `@<id>`; `state/sessions/<id>/events.jsonl` has one line with `room '@<id>'`, the lounge's `ts`, and no field outside the whitelist (send an extra `evil: 1`).
  - `a traversal session id is refused 400 and writes nothing`: `../../x` and `a/b`; `state/sessions` stays empty.
  - `headless entrypoints are ignored and never get a prompt id`: `sdk-cli` gives `{kind:'ignored'}` and no figure.
  - `a PermissionRequest gets a prompt id only from an interactive registry entry` (the lounge's leg of Ruling 7):
    - no registry entry: `{kind:'ok'}` with no `prompt`;
    - an entry with `entrypoint: 'sdk-cli'`: no `prompt`;
    - a live `cli` entry with a TTY: `prompt` matches `/^[A-Za-z0-9_-]{16}$/`.
  - `a session a room already folds is ignored` (no double events): a room `r1` with session `own-1` in its events gives `{kind:'ignored'}` for a POST with `session: 'own-1'`.
  - `the reply comes before any git call finishes`: a `place` dep that never resolves; the POST still answers within 300 ms.
  - `the body cap answers 413`.
  - `unknown, missing and mistyped fields degrade`: an extra field is dropped, `tool: 5` is dropped, no `event` is 400; nothing throws and the server keeps serving.
  - `an event outside HOOK_EVENTS is 400`: `MaitreNote`, `Foo` and a 48-character name are refused and write nothing.
  - `a session with no registry entry stays hidden until the grace ends` (Ruling 7): a POST with no registry entry answers `{kind:'ok'}` and `snapshot()` has no `@<id>`; after the injected clock passes `SHOW_GRACE_MS` and a `sessions.scanned(...)`, it is there.
  - `the lounge's caps equal the hook's`: `await import(pathToFileURL('plugin/hooks/trim.mjs'))`'s `CAP` deep-equals `HOOK_CAPS`.
- [ ] **Step 2: Failing tests** in `test/live-api.test.ts`:
  - `attached sessions are in the snapshot, the SSE stream and the floors`: a session view with `kind 'code', project 'api'` makes `floors()` include `api`, and the SSE client receives a `room` event with `room '@s1'`.
  - `refresh never sweeps a session as a vanished guest`: after `refresh()`, `@s1` is still shown, and no `exit` is emitted for it.
  - `a session leaving closes its floor when it was the last`.
  - `sessions never reach the doorman` (the cli wiring's filter is a pure function `forTicks(r: RoomState): boolean` exported from `live-api.ts`; test it).
- [ ] **Step 3: Run** `npm test`. Expect FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npm test`. Expect PASS.
- [ ] **Step 6: Commit** `feat(lounge): the hook API, and every session on its floor`.

### Task 6: Decisions: the long-poll and the answer route

**Files:**
- Create: `src/session-decisions.ts`, `test/session-decisions.test.ts`, `test/fixtures/answer-options-cases.json` (shared `{ block, options }` cases for `answerOptions`; Task 8 reads it too)
- Modify: `src/session-routes.ts`, `src/cli.ts` (board wiring), `test/session-routes.test.ts`

**Interfaces:**
- Consumes: `LiveSessions.block/live/answered`, `SessionsDeps.openPrompt/promptGone` (Task 4); `sessionRoutes` (Task 5); `blockHidden` (`room-state.ts`); `unsafeLine` (`text.ts`); `AnswerReply` (`lounge-reception.ts`).
- Produces (`src/session-decisions.ts`):

```ts
export const HOLD_MS = 25_000;
export const STALE_MS = HOLD_MS + 10_000;
export const DELIVER_MS = 3_000;
export const MAX_OPEN = 100;
export const DEFAULT_DENY = 'Denied from the maître lounge';
export const MOVED = 'this prompt moved on; look again';
export const NOT_PICKED = 'sent, but the session has not picked it up yet; check it';
export type SessionDecision = { behavior: 'allow' } | { behavior: 'deny'; message: string } | { behavior: 'answer'; label: string };
export type PollReply = { kind: 'wait' } | { kind: 'gone' } | { kind: 'decision'; decision: SessionDecision };
export class DecisionBoard {
  constructor(opts?: { now?: () => number; holdMs?: number; staleMs?: number });
  open(session: string, prompt: string): void;                 // over MAX_OPEN: the oldest is closed
  isOpen(session: string, prompt: string): boolean;            // open, not decided, and opened or polled within staleMs
  poll(session: string, prompt: string, closed: Promise<void>): Promise<PollReply>; // resolves at a decision, a close, `closed`, or holdMs
  delivered(session: string, prompt: string): void;            // the poll's response was written
  decide(session: string, prompt: string, d: SessionDecision): 'ok' | 'moved';
  pickedUp(session: string, prompt: string, ms: number): Promise<boolean>;
  close(session: string, prompt: string): void;                // its poll gets 'gone'; later polls too
  closeSession(session: string): void;
  onDelivered(fn: (session: string, prompt: string, d: SessionDecision) => void): void; // every delivery, however late
}
export type AnswerOptions =
  | { kind: 'permission'; choices: ('yes-once' | 'no')[] }   // ['no'] when truncated; never for ExitPlanMode
  | { kind: 'question'; labels: string[] }                    // the single plain question's option labels
  | { kind: 'none'; why: 'approve it in the session' | 'answer it in the session' }; // ExitPlanMode: 'approve…'; a coarse block (tool '') and any other question: 'answer…'
export function answerOptions(block: Block): AnswerOptions;  // pure; Ruling 13 in one place, used by answerSession and Task 7
export async function answerSession(sessions: LiveSessions, board: DecisionBoard, session: string, body: unknown): Promise<AnswerReply>;
```

**`answerSession` rules, in order:**
1. `isSessionId` → else `{status:400}`.
2. The body is an object with keys ⊆ {`prompt`, `choice`, `message`}:
   - `prompt` matches `/^[A-Za-z0-9_-]{1,32}$/`;
   - `choice` is a non-empty string of at most 500 characters;
   - `message`, if present, is a string of at most 500 characters with no `unsafeLine`;
   - else 400.
3. `live(session)`, `block(session)?.promptId === prompt` and `board.isOpen` → else `{status:409, error: MOVED}`.
4. Steps 4–5 read `answerOptions(block)` only; they hold no eligibility rule of their own. A `none` answer is 400 with its `why`, whatever the choice (so `ExitPlanMode` refuses `no` as well as `yes-once`). Permission:
   - `'yes-once'` → allow. Refused 400 `approve it in the session` when `block.truncated` or `block.tool === 'ExitPlanMode'`.
   - `'no'` → deny with `message?.trim() || DEFAULT_DENY`.
   - Else 400.
5. Question:
   - 400 `answer it in the session` when `blockHidden(block)`, `questions.length !== 1`, `multiSelect`, or `truncated`;
   - `choice` must equal one option label exactly → `answer`;
   - else 400.
6. `decide` → `'moved'` gives 409 `MOVED`.
7. `pickedUp(…, DELIVER_MS)`:
   - true → `{ok:true, lines:['answered']}` (the card is closed by the `onDelivered` wiring below);
   - false → `{ok:true, needsYou:true, lines:[NOT_PICKED]}`.

**Routes added to `sessionRoutes`:**
- `GET /api/hook/decision`, `auth === 'header'` only, query `session` and `prompt` validated as above. It replies with `board.poll(...)`; an unknown prompt is `{kind:'gone'}`. On the response's `finish` after a decision it calls `board.delivered`. On `req` `close` it resolves `closed`.
- `POST /api/sessions/<id>/answer`: `id` decoded and `isSessionId`. It replies `200 {kind:'ok', lines, needsYou?}`, or `{kind:'error', message}` with the status from `AnswerReply`.
- Wiring (in `cli.ts`, and the same in the tests' server):
  - `openPrompt: board.isOpen` and `promptGone: board.close` on `LiveSessions`;
  - `board.onDelivered((s, p, d) => sessions.answered(s, p, d.behavior === 'deny'))`, so a decision picked up after `DELIVER_MS` still closes the card;
  - `sessionGone: board.closeSession` (the dep is declared and called in Task 4; this task only wires it, and does not edit `src/sessions.ts`).

- [ ] **Step 1: Failing tests** in `test/session-decisions.test.ts` (fake clock):
  - `a decision resolves the waiting poll; pickedUp turns true once delivered`.
  - `a second decision on the same prompt is moved` (duplicate).
  - `close answers the poll and every later poll with gone`.
  - `a prompt with no poll for 35 s is no longer open`.
  - `a poll ends with wait after 25 s`.
  - `MAX_OPEN closes the oldest`.
  - `a prompt opened but never polled is open for 35 s` (Ruling 6: opened or polled).
  - `answerOptions matches every shared case`: each `{ block, options }` in `test/fixtures/answer-options-cases.json` (Bash → `yes-once`, `no`; truncated Bash → `no`; ExitPlanMode → `none`/`approve it in the session`; one plain question → its labels; two questions, `multiSelect`, a hidden question, a truncated question and a coarse block with `tool ''` → `none`/`answer it in the session`) deep-equals `answerOptions(block)`.
  - `the hook holds a poll as long as the lounge does`: read `plugin/hooks/session-hook.mjs` with `/const HOLD_MS = ([\d_]+);/`; it equals `HOLD_MS`, and the hook's `POLL_MS` (`HOLD_MS + 5_000`) is greater.
- [ ] **Step 2: Failing tests** in `test/session-routes.test.ts`. A real server and a hook simulated by `fetch` calls with the token header:
  - `allow from the lounge reaches the poll, and the card closes`: POST answer `{prompt, choice:'yes-once'}` → `200 {kind:'ok', lines:['answered']}`; the poll got `{behavior:'allow'}`; the view has no block.
  - `deny carries the reason, or the default`.
  - `a question answer sends the label; a label not offered is 400`.
  - `a stale click is refused`: a second PermissionRequest (new id `p2`); posting `p1` answers 409 `MOVED`; `p1`'s poll got `gone` (Review Focus 2).
  - `a duplicate click is refused`: second POST for `p2` → 409; the poll saw exactly one decision.
  - `the paired PostToolUse closes the card; its poll gets gone` (answered in the session).
  - `a parallel tool's PostToolUse does not close the card` (different `tool_use_id`; the block was opened by a `PreToolUse` with its own id before the `PermissionRequest`).
  - `a block with no matching PreToolUse closes on any PostToolUse` (Ruling 6, accepted): no `PreToolUse` before the `PermissionRequest`; another tool's `PostToolUse` closes the card and its poll gets `gone`.
  - `a replayed PermissionRequest is read-only after a restart` (Review Focus 1): a new `LiveSessions` + `DecisionBoard` replaying the file; the view has no `promptId`; posting the old id → 409.
  - `a decision for a session that left is refused`.
  - `nobody polling: the answer is sent but marked needsYou; a poll that comes later still gets it and closes the card`.
  - `truncated input: yes-once is 400, no works`; `ExitPlanMode: yes-once and no are 400`.
  - `the decision route needs the token header`.
- [ ] **Step 3: Run** `npm test`. Expect FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npm test`. Expect PASS. Then remove the `isOpen` check from `answerSession` on purpose, watch the stale-click test fail, and restore it.
- [ ] **Step 6: Run the real hook against the real route once:** in `test/session-routes.test.ts`, the case `the plugin hook and the lounge agree end to end` spawns `sh plugin/hooks/run.sh` (Task 2 harness) against the test server with a registry entry for the session, answers through the route, and asserts the exact allow JSON on the hook's stdout.
- [ ] **Step 7: Commit** `feat(lounge): answer any session's prompt from the lounge, once`.

### Task 7: Notifications for session prompts

**Depends on:** the folder-trust PR's `notify.ts` (`Shown.choices: Map<key, { label, answer }>`).

**Files:**
- Modify: `src/notify.ts`, `src/cli.ts` (pass `answerSession`), `test/notify.test.ts`

**Interfaces:**
- Consumes: `answerSession`, `answerOptions` (Task 6); `RoomState.outside`, `Block.promptId` (Task 4).
- Changes (`src/notify.ts`): the private `identity(room: string, block: Block)` becomes `identity(r: RoomState): string`, with today's room key for rooms and the session keys below for `r.outside`. `watch()` seeds `notified` with `identity(r)` for every blocked state in the snapshot, sessions included, and `roomUpdate` checks the same function.
- Produces: `NotifierDeps.answerSession?: (session: string, body: Record<string, unknown>) => Promise<AnswerReply>`. `Shown` gains `send: (body: Record<string, unknown>) => Promise<AnswerReply>`, so a choice goes to the room route or the session route.
  - `roomUpdate(room)`: when `room.outside` is set and `room.state === 'blocked'`, notify with:
    - title `` `maître · ${bodyText(room.outside.label)}` ``;
    - identity `` `${room.room}\0prompt\0${promptId}` ``, or `` `${room.room}\0coarse\0${room.since}` `` for a block with no `promptId`.
  - Choices only with a `promptId` and `outside.plugin`:
    - the buttons come from `answerOptions(block)` only (no rule copied here);
    - `permission` gets `yes` → `{prompt, choice:'yes-once'}` labelled `Yes, this time` when `choices` has `'yes-once'`, and `no` → `{prompt, choice:'no'}` labelled `No` (a truncated input gets `No` only);
    - `question` gets up to `MAX_CHOICES` of its `labels` with today's uniqueness rule;
    - `none` gets no buttons.
  - Body: the question, else `` `${block.tool}: ${block.detail}` ``, else `needs you (permission)` / `needs you (question)` for a coarse block.
  - Rooms are unchanged.

- [ ] **Step 1: Failing tests** in `test/notify.test.ts`, with the existing `spawnSpy` and fake `notify-send`:
  - `a session permission gets Yes, this time and No, and a click answers through answerSession`: `answerSession` was called with `('s1', { prompt: 'p1', choice: 'yes-once' })`.
  - `a session question offers its options`.
  - `a truncated session permission offers No only`.
  - `a session without the plugin, or a coarse block, gets a plain notification`.
  - `a session prompt is notified once per prompt id`.
  - `a session already blocked when the lounge starts is not notified again`: `watch()` on a snapshot holding a blocked `@s1` with `promptId 'p1'`, then the same state through `on`; no `notify-send` call. A new `promptId 'p2'` is notified.
  - `ExitPlanMode and a multiSelect question get no buttons` (the `answerOptions` `none` case).
  - `markup in a session's text is escaped in the body`: a question `<b>x</b> & y` gives body `&lt;b&gt;x&lt;/b&gt; &amp; y`.
  - `rooms keep their behaviour` (the existing tests stay green).
- [ ] **Step 2: Run** `npm test`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expect PASS.
- [ ] **Step 5: Commit** `feat(lounge): desktop notifications for every session's prompts`.

### Task 8: The lounge page: session figures, sub-figures, cards and buttons

**Depends on:** the one-figure fix (`live.js`, `panel.js`, `i18n.js`).

**Files:**
- Modify: `lounge/js/live.js`, `lounge/js/panel.js` (export `sessionOptions`), `lounge/js/reception.js`, `lounge/js/main.js`, `lounge/js/i18n.js`, `test/lounge/live.test.mjs`, `test/lounge/panel.test.mjs` (reads `test/fixtures/answer-options-cases.json`), `test/lounge/reception.test.mjs`

**Interfaces:**
- Consumes: the wire `RoomState.outside` and `Block.promptId` (Task 4); routes `api/sessions/<id>/answer` (Task 6), `/open` and `/message` (Task 9; the page shows their buttons only when `outside.open`/`outside.message` are set, which only Task 9 sets).
- Produces (`live.js`): `roomToAgents(room)` for `room.outside`:
  - `main.label = outside.label`;
  - `info.outside` sanitized: `host` from the five values, booleans only when `=== true`, `open` only `'herdr'|'tmux'`, `label` and `folder` strings;
  - `info.session = room.session` when `typeof room.session === 'string'`;
  - `where = project · branch`, else `outside.folder`;
  - subagents `` { id: `${id}/${s.id}`, label: `${outside.label} ↳ ${type}`, state: 'slot' } ``.
- Produces (`reception.js`):
  - `sendSessionAnswer(session, body, fetchImpl = fetch, lang = 'en', { timeoutMs = ANSWER_TIMEOUT_MS } = {})`, which resolves to `{ kind, lines, … }` like `sendAnswer`;
  - `openSession(session, fetchImpl = fetch, lang = 'en')`, which maps the `/open` reply (Task 9: `200 {kind:'ok'}`, or a non-200 `{kind:'error', message}`) to `{ ok: true } | { ok: false, message }`; a network error or an unparseable body is `{ ok: false, message }` too;
  - `sendSessionMessage(session, text, fetchImpl = fetch, lang = 'en', { timeoutMs = MESSAGE_TIMEOUT_MS } = {})`, which resolves to `{ kind, lines, … }` like `sendAnswer`.
- Produces (`panel.js`), `panelModel` for an agent with `info.outside`:
  - no `room`, `terminal`, `wake`, `conversation`, `handRun` or `guest` keys;
  - `session: info.session`;
  - `open: info.outside.open` (when set);
  - `followUp: info.outside.message === true`;
  - `outsideNote`: one of `panel.outdated`, `panel.noPlugin`, `panel.appNote` (host `desktop`) or `panel.terminalNote` (host `terminal`), first match in that order;
  - `block = sessionBlock(b, lang, info.outside)`:
    - read-only (note `panel.noPlugin` / `panel.outdated` / `panel.answerInSession`) when there is no plugin, it is outdated, or there is no `promptId`;
    - coarse (`tool === ''`): `intro` = `panel.waitsPermission` / `panel.waitsQuestion`;
    - permission: `{ live:true, kind:'permission', key:`prompt:${id}`, id:{ prompt:id }, options: yes-once (unless truncated) and no, denyReason: true }`. `ExitPlanMode` is read-only.
    - question: `{ live:true, kind:'question', key, id, options, freeText:false }` under Ruling 13.
    - Which of these applies is a JS copy of Task 6's `answerOptions`, `sessionOptions(block)` in `panel.js`, held to it by the shared cases file.
- `renderPanel` new options: `onSessionAnswer`, `sessionAnswerState`, `onOpenSession`, `openError`, `onSessionMessage`, `sessionMessageState`.
  - The deny reason is an `input` (`maxLength 500`, placeholder `panel.denyReason`); "No" sends `{ prompt, choice:'no', message }`.
  - The open button uses `panel.openTerminal`.
  - The follow-up field's label is `panel.peerNote`, plus `panel.mayHold` when `outside.mayHold`.
- `main.js`: one `answerStates` instance. `send` dispatches `a.info.outside ? sendSessionAnswer(a.info.session, …) : sendAnswer(a.id, …)`. A second `answerStates` handles session messages, as rooms' messages do.
- `i18n.js`, new keys (en / pt-BR):
  - `panel.noPlugin`: `No plugin events from this session, so the lounge only shows it: install maître's plugin (./setup --plugin), or type /reload-plugins in the session if it is installed` / `Nenhum evento do plugin desta sessão, então o lounge só a mostra: instale o plugin do maître (./setup --plugin), ou digite /reload-plugins na sessão se ele já estiver instalado`
  - `panel.outdated`: `update maître's plugin: claude plugin update maitre@maitre` (the spec's text, verbatim) / `atualize o plugin do maître: claude plugin update maitre@maitre`
  - `panel.answerInSession`: `Answer it in the session` / `Responda na sessão`
  - `panel.appNote`: `Runs in the Claude desktop app: the lounge cannot jump to this conversation on Linux, so switch to the app` / `Roda no app desktop do Claude: no Linux o lounge não consegue abrir esta conversa, então troque para o app`
  - `panel.terminalNote`: `Runs in a terminal window the lounge cannot bring forward` / `Roda numa janela de terminal que o lounge não consegue trazer para a frente`
  - `panel.waitsPermission`: `Waiting on a permission prompt` / `Esperando um pedido de permissão`
  - `panel.waitsQuestion`: `Waiting on a question` / `Esperando uma pergunta`
  - `panel.denyReason`: `Why not? (optional, Claude reads it)` / `Por que não? (opcional, o Claude lê)`
  - `panel.peerNote`: `Arrives as a message from another session, not as you typing` / `Chega como mensagem de outra sessão, não como se você digitasse`
  - `panel.mayHold`: `This session may hold it for approval` / `Esta sessão pode segurá-la para aprovação`

- [ ] **Step 1: Failing tests** in `test/lounge/live.test.mjs`:
  - `a session becomes its own figure keyed @id with its label`.
  - `a session's subagents are its own sub-figures`: ids `['@s1/a1']`, label `api ↳ reader`.
  - `junk in outside is dropped`: `open: 'xdg'`, `host: '<b>'` and `message: 'yes'` are absent from `info.outside`.
- [ ] **Step 2: Failing tests** in `test/lounge/panel.test.mjs` (existing `clickDoc`, `walkNodes`, `textOf`):
  - `a session permission offers Yes, this time and No, with a reason field`.
  - `a truncated session permission offers No only`.
  - `ExitPlanMode, multiSelect, several questions and hidden questions are read-only`.
  - `a session question offers its options and no free text`.
  - `sessionOptions matches answerOptions on the shared cases`: every `{ block, options }` in `test/fixtures/answer-options-cases.json` (Task 6) deep-equals `sessionOptions(block)`.
  - `no plugin, outdated, or no promptId: read-only with the matching note`.
  - `a coarse block shows Waiting on a permission prompt`.
  - `a session panel has no terminal, wake, conversation or hand-run parts`.
  - `the open button and the follow-up field appear only when the server offers them`.
  - `session text is never HTML` (anti-goal):
    - `task`, `reply`, `label`, a question and an option label all set to `<img src=x onerror=alert(1)>`;
    - rendering creates no node with `tag === 'img'`, and `textOf(root)` contains the literal string;
    - add `grep -n "innerHTML" lounge/js/panel.js` printing nothing as an assertion that reads the source.
  - `clicking No sends the reason`: `onSessionAnswer` got `{ prompt: 'p1', choice: 'no', message: 'not now' }`.
- [ ] **Step 3: Failing tests** in `test/lounge/reception.test.mjs`:
  - `sendSessionAnswer posts to api/sessions/<encoded id>/answer; 409 is moved`.
  - `openSession and sendSessionMessage post to their routes and map errors`: `/open` `200 {kind:'ok'}` gives `{ ok: true }`; `409 {kind:'error', message:'not running'}` gives `{ ok: false, message: 'not running' }`; a rejected fetch gives `{ ok: false, message }`.
- [ ] **Step 4: Run** `npm test`. Expect FAIL. `test/lounge/i18n.test.mjs` also fails until both tables have the keys.
- [ ] **Step 5: Implement.**
- [ ] **Step 6: Run** `npm test`. Expect PASS. Then `npm run demo` and check the demo lounge is unchanged (it has no session).
- [ ] **Step 7: Commit** `feat(lounge): session figures, their subagents, and their prompt cards`.

### Task 9: Open and follow-up backends, each verified first

**Files:**
- Create: `src/session-actions.ts`, `test/session-actions.test.ts`
- Modify: `src/session-routes.ts` (two routes), `src/lounge-reception.ts` (`terminalCommand(env, session = herdrSession(env))`, a new optional parameter only; export `checkMessage`, the `SpawnTerminal` type and `spawnDetached`, which `session-actions.ts` uses as `openOutside`'s default `spawnTerminal`), `src/herdr.ts` (`focusPaneTab`), `src/cli.ts` (`actions` dep), `test/session-routes.test.ts`, `test/herdr.test.ts`

**Depends on:** the folder-trust PR (it changes `src/lounge-reception.ts`).

**Interfaces:**
- Consumes: `OutsideSession` (Task 1); `LiveSessions.facts/live/block`, `SessionsDeps.actions` (Task 4); `displayEnv`, `terminalCommand`, `SpawnTerminal`, `spawnDetached`, `checkMessage` (`lounge-reception.ts`, exported by this task); `cleanEnv`.
- Produces (`src/session-actions.ts`):

```ts
export function herdrTarget(f: OutsideSession): { pane: string; session: string } | undefined; // HERDR_PANE_ID + session named by HERDR_SOCKET_PATH (rule from Step 1)
export function tmuxTarget(f: OutsideSession): { pane: string; socket: string } | undefined;   // TMUX "<abs socket>,<pid>,<n>" and TMUX_PANE /^%\d+$/
export function socketOk(path: string, uid: number): boolean; // absolute, lstat isSocket, owned by uid, parent dir mode & 0o077 === 0
export function actionsFor(f: OutsideSession, env: NodeJS.ProcessEnv): Pick<OutsideInfo, 'open' | 'message'>;
export async function openOutside(f: OutsideSession, env: NodeJS.ProcessEnv, deps?: { spawnTerminal?: SpawnTerminal }): Promise<{ ok: true } | { ok: false; status: number; message: string }>;
export async function sendPeerMessage(path: string, text: string, opts?: { replyMs?: number }): Promise<{ sent: true } | { sent: false; why: string }>; // replyMs default 1_000
export const PEER_SENT = 'sent as a message from another session';
export const PEER_MAY_HOLD = '; it may be held for approval';
export const NOT_DELIVERED = 'not delivered';
```

- Produces (`src/herdr.ts`): `focusPaneTab(paneId: string, session: string): Promise<void>`. It runs the focus command from Step 1 with `--session <session>` (through `rawHerdr` with `MAITRE_HERDR_SESSION` set to `session` in the env it passes), and throws `HerdrError` like the other calls.

- Routes:
  - `POST /api/sessions/<id>/open`, replying `200 {kind:'ok'}`, or `{kind:'error', message}` with the status below (Task 8's `openSession` parses exactly these two):
    - 409 `not running` unless `live`;
    - 409 `cannot open this session from the lounge` unless `actionsFor(...).open`;
    - else `openOutside`: `{ok:true}` → `200 {kind:'ok'}`; `{ok:false, status, message}` → `status {kind:'error', message}`.
  - `POST /api/sessions/<id>/message`:
    - body `{text}` with the room route's `checkMessage` rules (export it from `lounge-reception.ts`);
    - 409 while the session's block has a `promptId` (`answer the prompt first`);
    - 409 unless `message`;
    - else `sendPeerMessage(facts.messagingSocket, …)` → `200 {kind:'ok', lines:[PEER_SENT + (mayHold ? PEER_MAY_HOLD : '')]}`, or `{kind:'notSent', lines:[`${NOT_DELIVERED}: ${why}`]}`.

- [ ] **Step 1: Verify herdr (go/no-go).** Use a throwaway herdr session `maitre-verify-<random>`, never `maitre`. Run a plain shell in two tabs, then:
  - (a) record `HERDR_SOCKET_PATH` in a pane and the rule that names the session from it;
  - (b) record which of `herdr --session <s> tab focus <id>`, `workspace focus <id>` (after `pane get <pane>` gives its workspace) changes the focused tab, read back with `tab list`/`workspace list`;
  - (c) whether `herdr --session <s>` in a new terminal attaches to that session.
  - Write the three facts into the commit body, then stop and delete the session (`herdr session delete`).
  - **No-go** (no command focuses a pane's tab) → `actionsFor` never sets `open: 'herdr'`, and `herdrTarget` and `focusPaneTab` are not written.
- [ ] **Step 2: Verify tmux (go/no-go).** On a private server (`tmux -S $(mktemp -d)/s new-session -d`, two windows):
  - check that `tmux -S <s> select-window -t <pane>` then `select-pane -t <pane>` exit 0 with no client attached;
  - check that `tmux -S <s> attach-session -t <pane>` from a terminal lands on that pane;
  - record it, then `kill-server` that socket only.
  - **No-go** → no `open: 'tmux'`.
- [ ] **Step 3: Ship the conservative socket rule.** `sendPeerMessage` resolves `{sent:true}` once the line is written and the socket ends or stays quiet for `replyMs`. It resolves `{sent:false, why}` only on a connect or write error. Bytes the socket writes back are ignored here; Task 10 records them.
- [ ] **Step 4: Failing tests** in `test/session-actions.test.ts`:
  - `herdrTarget reads the pane and the session from the env (rule from Step 1)`.
  - `tmuxTarget needs an absolute socket and a %n pane`.
  - `socketOk refuses a file, a symlink, another owner and a group-writable folder`: a real `net.Server` on a short temp path for the good case.
  - `sendPeerMessage writes exactly one JSON line`: a test server receives `{"type":"user","message":{"role":"user","content":"hi\nthere"}}\n`.
  - `sendPeerMessage: a refused connection is not delivered`.
  - `openOutside focuses the herdr tab and opens a terminal on that herdr session`: `herdrSandbox()`; the fake herdr's calls end with the focus command from Step 1, and `spawnTerminal` got `[..., 'herdr', '--session', '<s>']`.
  - In `test/herdr.test.ts`: `focusPaneTab passes the given session, not MAITRE_HERDR_SESSION`: the fake's argv starts with `['--session', 'other']` while `process.env.MAITRE_HERDR_SESSION` names the sandbox's session.
  - `openOutside on tmux selects the pane, then attaches`: a fake `tmux` on `PATH` (`fakeBin`); argv as in Step 2.
  - `actionsFor offers only what was verified and what the facts support`.
- [ ] **Step 5: Failing tests** in `test/session-routes.test.ts`:
  - `open is refused for a session with no verified backend`: `409 {kind:'error', message:'cannot open this session from the lounge'}`; a session that left gives `409 {kind:'error', message:'not running'}`.
  - `open replies {kind:'ok'} when the backend opens it` (an injected `spawnTerminal` and the fake herdr or tmux from Step 4).
  - `message is refused while a prompt is open, and for a session with no socket`.
  - `message reports sent, with the hold note for a bypass-mode session`.
  - `a client cannot choose the socket or the pane`: the body fields `path` and `pane` are 400 (unknown field).
- [ ] **Step 6: Run** `npm test`. Expect FAIL.
- [ ] **Step 7: Implement**, then wire `actions: (f) => actionsFor(f, env)` into `LiveSessions`.
- [ ] **Step 8: Run** `npm test`. Expect PASS.
- [ ] **Step 9: Commit** `feat(lounge): open a session where it runs, and send it a follow-up`.

### Task 10: End to end with a real throwaway `claude` (optional, never in CI)

**Files:**
- Create: `test/session-e2e.test.ts`

**Gate:** the whole file is `test.skip` unless `process.env.MAITRE_E2E_CLAUDE === '1'` **and** `claude` is on `PATH`. The skip message names both. CI never sets the variable.

**Setup per run:**
- A temp root with short paths: `MAITRE_HOME`, `XDG_CONFIG_HOME`, and a work folder that is a **sibling** of `MAITRE_HOME`, never under it (the scan drops folders under `MAITRE_HOME`).
- `runtime.json` written with `runtimeContent(process.execPath, MAITRE_HOME)`.
- An in-process lounge (`startLoungeServer` port 0 + `LiveRooms` + `LiveSessions` + `DecisionBoard` + `sessionRoutes`), then `claimLounge(port, env)`.
- The scan deps are `defaultScanDeps` with `proc: onlyPids(procReader(), new Set([child.pid]))`, so no other process is read. The registry dir is the real one (Claude Code writes there), so the test sets Task 1's `ScanDeps.onlyFiles` to `` (name) => name === `${child.pid}.json` ``, for both the scan and `sessionRoutes`' `scan` deps: every other session's file is skipped unread. This task changes no file under `src/`.
- `claude` runs with:
  - the real `HOME` (login);
  - env `cleanEnv(process.env)` with every `MAITRE_*` key removed, plus `{ XDG_CONFIG_HOME, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }`;
  - args `--input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --permission-mode default --setting-sources project,local --plugin-dir <repo>/plugin --model haiku`;
  - `cwd` = the work folder.
- Before the first line, send `{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize"}}`. Never answer a `can_use_tool` control request: the lounge answers.
- Before and after, record `readlinkSync` of the `claude` on `PATH` (when it is a symlink) and assert it is unchanged.
- `finally`: SIGTERM the child by PID, then SIGKILL after 5 s if it is still alive.

- [ ] **Step 1: The test cases:**
  - `allow from the lounge runs the tool`:
    - send the user message `Use the Bash tool to run: touch e2e-ok.txt. Then reply DONE.`;
    - wait ≤ 90 s for a view with `block.kind === 'permission'` and a `promptId`;
    - POST `/api/sessions/<id>/answer` `{prompt, choice:'yes-once'}` with the token header → `kind 'ok'`;
    - `e2e-ok.txt` exists within 60 s, and `events.jsonl` has a `PostToolUse` with the block's `tool_use_id`;
    - the first line's `entrypoint` is `'claude-desktop'`.
  - `deny with a reason keeps the tool from running`: second message `…touch e2e-no.txt…`, answer `{choice:'no', message:'not in this test'}`; the file does not exist 20 s after a `PostToolUseFailure`, `PermissionDenied` or `Stop` line.
  - `a follow-up through the messaging socket reaches the session`:
    - once the registry shows the session `idle`, POST `/message` `{text:'Reply with the single word PLUM.'}`;
    - wait ≤ 60 s for a `Stop` whose `last_message` contains `PLUM`;
    - also open the socket directly once, write the same line, and record any bytes it writes back within 1 s. If they show a refusal shape, add it to `sendPeerMessage` in a follow-up commit, with a test.
  - `claude -p never reaches the lounge`:
    - run `claude -p "Reply OK" --plugin-dir <repo>/plugin --model haiku --setting-sources project,local` with the same env minus `CLAUDE_CODE_ENTRYPOINT`;
    - assert zero `/api/hook` requests during the run (the server counts them);
    - record the entrypoint the wrapper saw by temporarily pointing it at a logging copy of `run.sh` in the temp folder, and put that value in the commit body.
    - If that value is `cli`, this case goes red by design: stop and tell the controller (Ruling 7). Do not widen or loosen the assertion; the wrapper gate stays, and the lounge's registry check is what keeps the run off the floor.
  - `a terminal claude exports CLAUDE_CODE_ENTRYPOINT=cli to its hooks` (skipped without `tmux`):
    - start `claude --plugin-dir <logging copy> --model haiku --setting-sources project,local` in a private tmux server (`tmux -S <short tmp>/t new-session -d`), with the same env as above minus `CLAUDE_CODE_ENTRYPOINT`;
    - answer the folder-trust dialog with `tmux send-keys Enter` once `capture-pane` shows it;
    - assert the logged `SessionStart` environment has `CLAUDE_CODE_ENTRYPOINT=cli`;
    - `/exit`, then `kill-server` on that socket only.
    - If the value is not `cli`, stop and tell the controller: `run.sh`'s allow-list would drop every terminal session.
- [ ] **Step 2: Run** `npm run build && MAITRE_E2E_CLAUDE=1 node --test dist/test/session-e2e.test.js`. Expect PASS. Then run without the variable and expect `skipped`.
- [ ] **Step 3: Record in the commit body** what Claude Code itself wrote under the real `~/.claude`: a transcript folder named after the temp path under `projects/`, registry files (gone on exit), caches. The test deletes none of it.
- [ ] **Step 4: Commit** `test: end-to-end session answers with a real throwaway claude (opt-in)`.

### Task 11: Docs

**Files:**
- Modify: `docs/design.md`, `docs/guide.md`, `README.md`, `CONTRIBUTING.md` (bump `plugin/.claude-plugin/plugin.json`'s `version` when `plugin/` changes)

- [ ] **Step 1: `docs/design.md`.**
  - Add under §7 the milestone **M6 · Every session in the lounge**, one paragraph in the existing voice: the plugin, the store, decisions, notifications, open and follow-up, and what was verified and what was not.
  - Add a §6 subsection "Every Claude Code session":
    - the hook ↔ lounge contract (Task 2's Interfaces);
    - the prompt rules (Rulings 5, 6, 13);
    - liveness (Ruling 19);
    - storage and rotation (Rulings 1, 2);
    - the headless and room exclusions;
    - security.
  - Update the §2 goals and the §3 constraints where "herdr only" is no longer true.
- [ ] **Step 2: `docs/guide.md`.**
  - Add a section "Every Claude Code session (the plugin)": what `./setup --plugin` runs, that only sessions started after the install (or after `/reload-plugins`) are answerable, what the lounge shows without it, the answer rules, and the desktop-app note.
  - Add "Removing the plugin": `claude plugin uninstall maitre@maitre`.
- [ ] **Step 3: `README.md`.**
  - Roadmap: `- [x] **M6 · Every session in the lounge:** …`, saying what the e2e covered and that the owner's real check is the last step.
  - FAQ:
    - "Does maître change my Claude Code settings?" (no: the plugin is installed only with your yes, through `claude plugin install`);
    - "Can it answer the Claude desktop app?" (yes, permissions in ask mode and questions in any mode; it cannot open the exact conversation on Linux).
  - Comparison table:
    - "Watching the agents" gains every Claude Code session through the plugin (M6);
    - "Session backends" becomes "herdr for maître's rooms; any session for watching and answering (M6)";
    - "Maturity" lists M6.
  - Features list: one line.
- [ ] **Step 4:** Run `grep -rn "herdr only" README.md docs/guide.md docs/design.md` and fix what is now wrong. `npm test` stays green (asset and README tests).
- [ ] **Step 5: Commit** `docs: M6 · every session in the lounge`.

### After the plan: the owner's real-use check (manual, not an implementer task)

The owner runs it with real desktop-app sessions and a herdr room at once, and records in the PR:
- install via `./setup --plugin` (from the checkout: `claude plugin marketplace add ./` until GitHub has the plugin);
- figures per session, including one plain terminal `claude` (outside herdr and tmux);
- an allow, a deny, and a question;
- the card closing when answered in the app;
- the lounge stopped (sessions unaffected).

The owner may also try the candidate "Open in app" URL by hand (Ruling 17).

---

## Self-review

- **Spec coverage:**
  - §1 success → Tasks 2–8 and the owner's check.
  - §2 goals:
    - plugin and marketplace → 2;
    - setup offer → 3;
    - every live session, from plugin or registry → 1, 4, 5;
    - one figure per id, subagents → 4, 8;
    - answer → 6, 8;
    - open buttons → 9 (desktop: Ruling 17);
    - follow-ups → 9;
    - herdr rooms unchanged → the `MAITRE_ROOM` gate (2) and `knowsSession` (5).
  - Anti-goals:
    - session never slowed → 2's bounded tests;
    - no config writes → 3;
    - token and no HTML → 5, 6, 8, 7;
    - no double events → 2, 5;
    - wrong prompt → 6.
  - §3 → Global Constraints.
  - §5.1–5.5:
    - 5.1 → 2, 3;
    - 5.2 → 1, 4, 5, 6, 7;
    - 5.3 → 9;
    - 5.4 → 5, 6;
    - 5.5 → Rulings 7–12, Task 0, 1, 4.
  - §6 → 2, 4, 6, 10, owner check.
- **Gaps found and fixed in this pass:**
  - the notifier needed a session route of its own (added `send` on `Shown`);
  - the `~` sweep in `refresh()` would have exited session figures (keys moved to `@`);
  - the ticks would have seen sessions (`forTicks`).
- **Type consistency:**
  - `sessionKey`, `OutsideSession`, `OutsideInfo`, `Place`, `DecisionBoard`, `SessionDecision`, `answerSession`, `HOOK_PROTOCOL` and `actionsFor` are named the same in every task that uses them;
  - `Block.promptId` is set in Task 4 and read in 6, 7, 8;
  - `openPrompt`/`promptGone`/`sessionGone`/`interactive`/`actions` are declared in Task 4 and wired in 5, 6 and 9;
  - `answerOptions` is defined once in Task 6 and used by 6 and 7; Task 8's `sessionOptions` is its JS copy, held to it by shared cases;
  - `onlyFiles` and `OutsideScan` are Task 1's; Tasks 4, 5 and 10 only consume them.
- **Not verified before building** (each has a step that measures it):
  - the `CLAUDE_CODE_ENTRYPOINT` a terminal and a `claude -p` export to hooks (Task 10);
  - the manifest shape and the `claude plugin list` format (Task 2 Step 6);
  - herdr tab focus and tmux headless select (Task 9 Steps 1–2);
  - the socket's reply bytes (Task 10).
- **Proportion:** the plan is about 960 lines against a 113-line spec, with three code blocks, all interface signatures. The length is the decided interfaces and test names across 12 tasks, not code bodies.
- **Unmappable:**
  - IDE sessions (Ruling 8);
  - "Open in app" (Ruling 17);
  - a reliable "not delivered" for held peer messages (Ruling 18: only detectable refusals);
  - macOS (spec: later).
