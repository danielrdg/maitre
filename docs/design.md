# maître: design

Date: 2026-11-25

This is the English version of the original design spec. Section numbers match the original. Where the spec says "the user", it means the one person who runs maître on their machine.

## 1. Intent and why

maître is an orchestrator for Claude Code agents that runs in the terminal and comes with a pixel-art lounge for watching what the agents do.

The starting point is firstmate, which the author uses day to day. maître makes a few different bets:

- **One room per topic.** firstmate is built around a single liaison: you talk only to the first mate ([README](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L44)). maître gives each topic its own room, so unrelated requests never share a context.
- **Cleanup on idle time.** firstmate tears a task down after it ships or reports, refusing dirty worktrees and unlanded work ([architecture](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L469)). maître keeps that never-lose-work rule and also closes rooms that sit idle with nothing pending.
- **A small, typed core.** At firstmate commit `64254de4`, the shell scripts under [`bin/`](https://github.com/kunchenguid/firstmate/tree/64254de47a2989add6412949e98c36e3964b24aa/bin) total about 145 thousand lines, and `AGENTS.md`, imported by `CLAUDE.md` ([CLAUDE.md](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/CLAUDE.md?plain=1#L2)), is about 7,350 words. maître aims for a TypeScript core with unit tests and a reception contract capped at 1,500 words.
- **Routing that learns.** firstmate documents dispatch profiles and an optional typed resolver ([architecture](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L367-L371)). maître records each room's outcome and shows it with `maitre stats`; with `routing.learn`, `maitre stats` also suggests changes to the routing table (M5b3), and nothing rewrites the table by itself.

maître has to be simple to open (one command), keep each conversation in its own place with an automatic name, save tokens by routing the right model per task, clean up what is no longer needed without asking, and show all of it in a lounge that is pretty, light and alive, something you can leave open all day.

The repo is a product for other people too. Whoever clones it must get a complete orchestrator with automatic routing after a guided setup, with nothing of the author baked in. The README has to be as polished as firstmate's.

## 2. Goals, non-goals and anti-goals

**Goals**
- `maitre` in a terminal opens everything: herdr in the `maitre` session, the reception and the lounge.
- Every request goes through the reception, which sends it to an existing room or creates a new one, named after the topic.
- The reception finds the project by itself from an index of repositories. It only asks when it is ambiguous.
- Model routing per task, with each room's outcome recorded so the table can be tuned with evidence.
- Automatic cleanup: a room idle for 4 h with nothing pending closes on its own and leaves minutes.
- A real-time lounge that shows states, alerts when someone needs the user, and lets the user answer right there.
- Every Claude Code session the user starts, in the Claude desktop app or in a terminal (herdr, tmux or plain), shows up in the lounge as one figure, and its permission and question prompts can be answered from the lounge, through an optional plugin (M6, §6.10).
- Anyone clones, runs `./setup` (or `maitre setup`), says where their repos live and starts using it. Everything personal (state, memory, local config) stays out of git.

**Non-goals (v1)**
- Other harnesses (Codex, Pi, OpenCode). v1 is Claude Code only.
- Other session managers (tmux, zellij) for maître's own rooms. Rooms are herdr only. A session you start yourself in tmux, a plain terminal or the Claude desktop app is watched and answered through the plugin (M6), whatever runs it.
- macOS and Windows. v1 is Linux; macOS comes later, without blocking the design.
- Remote or multi-user use. One person, one machine.
- Replacing each repo's CI, review or merge policy.

**Anti-goals (if this happens, it failed even if it works)**
- The lounge hiding a stuck agent. "Needs you" has to be the loudest thing on screen, and the sound has to play.
- Cleanup deleting work that has not left the machine (unpushed commit, uncommitted change).
- The reception piling up context until it gets slow and expensive.
- Becoming another bash orchestrator: critical logic without tests, or instructions that grow without a ceiling.
- The plugin slowing down or breaking a Claude Code session. Its hook stays within a fixed budget, and every failure is a silent exit with nothing printed, so the session asks its own dialog.

## 3. Constraints

- Linux, Node 20, herdr 0.8.x, Claude Code 2.1.x, `gh` authenticated. The plugin (M6) needs Claude Code 2.1.333 or newer (measured on 2.1.334); opening a session in tmux needs tmux (measured on 3.4).
- **maître never writes Claude Code's configuration** (`~/.claude/settings.json`, `~/.claude.json`, anything else under `~/.claude`). The plugin is installed only by `claude plugin …` commands, which `maitre setup` runs after an explicit yes (§6.10). A room's hooks keep reaching Claude Code through `--settings` for that session only.
- The lounge runs in a local browser, with no mandatory build step and no CDN in production. Fonts ship inside the repo.
- No third-party assets: sprites, scenery and sounds are generated by code, as in the v5 mockup. The Pixelify Sans and Silkscreen fonts are OFL and can be redistributed.
- The lounge server listens on 127.0.0.1 only, behind a random token. The token never appears in a process's command line: windows open with a one-time ticket in their command line, which the page trades for the token as a cookie (M2b).
- **Threat model: a single-user desktop.** maître assumes no untrusted local users. On a shared machine another user can race a window's ticket out of the process list while Chrome starts, or take the lounge's old port after a restart moved it and receive an open window's cookie; either way they hold the token, which is permanent until the owner rotates it (stop the lounge, delete `$MAITRE_HOME/lounge.json`). Hardening (rotating the token when the port changes, a 0600 launcher file instead of the ticket in argv) is a follow-up.
- The repo is personal and **public**, named `maitre` (all lowercase, at `danielrdg/maitre`), MIT licensed (the designer's default, same as firstmate).
- **Repo language: English.** README, code, comments, CLI messages and docs are in English. The lounge shows English text by default, with `pt-BR` available as an interface language. This design becomes `docs/design.md` in English.
- **An aesthetic, complete README, in English**, carrying the identity of the neon pixel "maître" logo from the mockup: the Pixelify Sans font, neon pink and gold over lacquer red.
  - The top has a pixel-art banner with the neon sign and a GIF of the lounge.
  - The README also has:
    - badges;
    - "What is it";
    - features illustrated with the sprites;
    - quick start;
    - "How it works" with a diagram;
    - the state map as a table with the characters;
    - configuration;
    - comparison with firstmate;
    - FAQ;
    - credits and license. It must not contain anything from the author's employer or personal setup: project names, state, configs, or real PR names in the mockups.

## 4. Approaches considered

| | How it works | Wins | Loses |
|---|---|---|---|
| **A. Distro + herdr + hooks** (chosen) | A folder with instructions and scripts, plus a CLI and a daemon in TypeScript. Rooms are interactive `claude` sessions in herdr tabs. Claude Code hooks emit events, and the daemon pushes them to the lounge over SSE. | Real interactive rooms (the user walks in and talks), the terminal, skills and plugins the user already has, and a real-time lounge. | Tied to herdr in v1. |
| B. Own app on the Agent SDK | A daemon launches the agents through the SDK. | Full control of cost, queue and state. | Rooms stop being Claude Code; "walking into a room" would need a custom chat. |
| C. All bash | Scripts only, like firstmate's `bin/`. | No runtime dependency. | The author wants the router, janitor and state machine in typed TypeScript with unit tests. |

A was chosen.

## 5. What was decided

- **Name:** maître, with the command `maitre`.
- **Reception + rooms.** Each topic becomes a room with an automatic name. The user can walk into a room and talk to it directly.
- **Project discovered automatically**, like Claude Desktop's "my computer". The user does not `cd` into a project.
- **Cleanup (option A):** a room disappears after 4 h idle, only if nothing is pending. With something pending, it goes to the couch (visibly archived) until resolved. The 4 h are configurable.
- **Models:**
  - Haiku for simple tasks (read, summarize, classify, name, write minutes).
  - Sonnet for the reception, exploration and already-clear changes.
  - Opus for development.
  - Fable as the advisor, consulted before a big decision, when the room is stuck, and before calling something done.
- **Second brain:** a markdown folder with `[[links]]`, Obsidian-compatible, without depending on it.
- **Lounge:** side-view pixel art, based on the v5 mockup, approved as the visual direction.
  - 16x32 characters generated by code, with Pixelify Sans in panels and Silkscreen in names.
  - Party vibe: yellow light, Chinese hall, lots of smoke, casino, a bar with coffee and whisky.
- **Doorman:** at most **6 active rooms** at a time by default (configurable). Rooms on the couch or waiting for merge do not count.
- **Permissions:** rooms run in `--permission-mode auto`. The classifier allows what is safe and only stops on what is risky, and those stops become "needs you" in the lounge. No extra rule for push and `gh pr create`; they follow auto mode's judgment.
- **Several projects = a building.** The facade at night is the overview, and each project is a floor. The ground floor is the lobby (maître's reception, queue on the sidewalk, doorman). The terrace on top is the shared smoking area.
- **State map:**

| State | Where | What it does |
|---|---|---|
| Queued (full house) | Sidewalk | Waits for the doorman (active room cap). |
| New room, planning | Floor bar | Drinks coffee. |
| Working | Floor table | Plays cards; each tool used becomes a card. |
| Subagent reading | Slots | Pulls the lever on each read. |
| Waiting on something outside (CI, build, tests, bot) | Terrace | Smokes; the ashtray fills over time. |
| Consulting Fable | Moon gate / VIP | Talks to the boss with the cigar. |
| Needs you | Lobby reception | Rings the bell, with a red "!" and sound. |
| Ready for you to look (finished the turn without asking anything) | Bar counter | Sits with a colorful drink and a green ✓ balloon. **No sound.** Clicking shows the room's last message. |
| Delivered (PR open) | Bar | Whisky. |
| Merged | Dance floor | Dances, then leaves through the door; the demo adds fireworks in the window. Live rooms dance only while at rest. |
| Parked with something pending | Couch | Naps. |
| Closed | Door | Leaves. |

- **Ambient smoking:** outside the terrace, agents smoke at random: in the queue, playing cards (cigarette in the corner of the mouth), at the bar, on the couch. This is only atmosphere and does not change the state, because **the place tells the state**. On the terrace everyone smokes, always. Each agent draws a "habit" (heavy, light or none), and smoking sessions show up at random moments. All that smoke rises and thickens the haze under the ceiling.
- **Lounge interactions:**
  - Clicking an agent shows its context: task, repo and branch, last steps, time and tokens.
  - If the agent is stuck, it shows the reason, the options (with the recommended one marked) and a free-text field. The chosen answer goes to the room.
  - The slot lever is playable, with a visual and audible jackpot.
  - There is a sound when someone gets stuck, and the sound can be turned off.
  - **A musician with a soundtrack of their own.** Clicking the musician turns the music on or off and picks one of six styles, one per floor theme. The music is generated live by code (WebAudio), with no third-party track, so no copyright.
    - **Lounge:** a pentatonic melody on a synthesized flute over soft pad chords, gently swung, with a zither run at the end of a phrase.
    - **House:** four-on-the-floor kick, off-beat hi-hat, chord stabs and bass, and an arpeggio in some songs.
    - **Jazz:** walking bass, swung ride, ii-V-I chords with soft voicings, and a synthesized sax playing the head, then improvising on the scale.
    - **Exotica:** slow, with vibraphone and marimba, bongos, a shaker and lush pad chords.
    - **City pop:** mid-tempo, with electric-piano chords, slap bass, a kick on every beat, a backbeat and a sax line.
    - **Bossa nova:** nylon-guitar chords on the two-bar bossa pattern over a thumb bass, brushes and a rim click, and a soft flute.
    - Each style has at least three songs, each with its own tempo, chord progression, length (8 to 16 bars) and composed tune. The musician plays a song to its end, then the style's next song, wrapping around; switching style starts the new style's next song.
    - Volume is separate from the effects, and the musician and the little notes follow the tempo.

## 6. How it works

### 6.1 Pieces

```
~/maitre/                      ← repo clone (the "house")
  AGENTS.md                    ← reception contract (short, with a word ceiling)
  room-AGENTS.md               ← contract appended to each room
  bin/maitre                   ← CLI
  src/                         ← TypeScript: cli, daemon, router, janitor, herdr, hooks
  lounge/                      ← lounge page (canvas + plain JS, local fonts)
  hooks/maitre-hook.mjs        ← one hook for every Claude Code event
  plugin/                      ← the Claude Code plugin for every other session (M6, §6.10)
  .claude-plugin/marketplace.json ← makes the repo a one-plugin marketplace
  config/                      ← routing.json, capacity, projects.roots (versioned with defaults)
  state/                       ← (gitignored) rooms/, events.jsonl, projects.json, queue.json
  memory/                      ← (gitignored) vault: minutes/, decisions/, preferences.md
```

- **`maitre` CLI:**
  - `maitre` opens or attaches to the `maitre` herdr session, starts the daemon if it is not running, and opens the lounge.
  - Subcommands for the reception and for scripts: `route`, `room open|send|close|list|wake`, `status`, `index`, `janitor`, `stats`.
  - Doors (M2b): `serve` (the daemon, run by the login service), `open` and `prompt` (the lounge and quick-prompt windows), `setup`.
- **Daemon (`maitre serve`):**
  - a single Node process;
  - receives events from the hooks;
  - keeps the room registry;
  - runs the doorman (queue and capacity) and the janitor;
  - serves the lounge (HTTP + SSE) on 127.0.0.1.
- **Reception:** a `claude --model sonnet` session in herdr's "reception" workspace, with the house `AGENTS.md`. It does not work: for each request it calls `maitre route` and acts on the result.
- **Room:** a herdr workspace named `<project> / <room>`.
  - Runs `claude --model <model>` inside the room's worktree.
  - Receives an initial brief and `room-AGENTS.md` (via `--append-system-prompt` or equivalent).
  - Defines Haiku subagents for reading (via `--agents` or equivalent).
- **Single hook:** registered in the Claude Code settings of each room and of the reception.
  - Reads the event.
  - Identifies the room by the `MAITRE_ROOM` environment variable, which maître sets when opening the room.
  - Sends it to the daemon. If the daemon is down, appends it to `state/events.jsonl` for replay.
  - Must be fast and never block the agent.

### 6.2 Life of a request

1. The user writes in the reception.
2. The reception runs `maitre route "<request>"`. The router is a short Haiku call (`claude -p --model haiku`, JSON output, with flags that cut inherited context; see spike 0) with three inputs: the project index, the open rooms (name and one-line summary), and recent minutes from the vault. It returns `{project, room: existing|new, name, task_type, has_code, confidence, question?}`. Haiku **does not pick the model**: code maps `task_type` to a model with the table in section 6.3.
3. When `question` is set (ambiguous), the reception asks the user and routes again.
4. If the room exists: `maitre room send <room> "<request>"` delivers the text via `herdr agent prompt`.
5. If the room is new: `maitre room open`.
   - If capacity is full, the room enters the queue and the reception says so.
   - If there is a seat, maître creates the worktree (`git fetch`, branch `maitre/<room>` from the project's base), creates the herdr workspace, and starts `claude` with the brief.
6. The reception answers the user in one line: where the request went.

**Router memory (M3b).** The router's prompt lists the 10 newest minutes in the vault (room, project, closed date, first line of "What was asked"), inside the same data fence as the request, so their text is data and never instructions. It also lists parked rooms, and dead rooms whose session is known and whose record is `resumable` (§6.6), among the open rooms with the state `parked`: a follow-up routed to one of them wakes it (§6.6) and then delivers the request. For a new room the router may answer `continues: <closed room>`. The name must already be a valid room name (`roomSlug(x) === x`) and must have minutes in the same project (a scratch room continues only a scratch room). The new room's brief then gets that room's newest minutes, up to 6 KB and within the brief's size cap, fenced and under `# Minutes of <room> (closed <date>)`. A `continues` that fails any check is dropped without failing the route. When the router's `claude` call fails, the error quotes the reason `claude` gives in its JSON on stdout (an expired login, say), on one line, with control and bidi characters replaced and clipped to 200 characters, next to the first line of stderr.

The reception's context grows only with these short exchanges. It can be restarted without losing anything, because all state lives in the daemon and on disk.

**The reception does not work, and code guarantees it, not just instructions.** It starts with restricted tools (`--tools`/`--allowedTools`) and a maître `PreToolUse` hook. That hook denies any Bash that is not `maitre …` and any file write. It also starts without the user's personal plugins and hooks that would pull it off its role (for example, a hook that forces brainstorming), via maître's `--setting-sources`/`--settings` (spike 0).

### 6.3 Model routing

- **Base table** in `config/routing.json`: task type to model, applied by code. The owner can override it in `$MAITRE_HOME/config.json` with `routing.models` (`{"routing": {"models": {"change": "opus"}}}`), read entry by entry on top of the file. A missing `routing` or `models` is silent; an unknown task type or model is ignored with one warning each; a `routing` or `models` of the wrong shape, or an unreadable `config.json`, gives one warning and the shipped table. A queued request keeps the model it was routed with, and nothing writes either file. `maitre stats` prints the table in force first, each model with its source (`routing.json` or `override`) and the warnings.
- **Inside the room:** reading and gathering go to a Haiku subagent. Fable is the advisor: it uses the account's advisor tool if available, otherwise a subagent with `model: fable`.
- **Learning (M5b1, done):** each room records, when it closes, what its outcome line holds (§6.5): the task type and model, how it closed, its PR state, blocks, parks and wakes. `maitre stats [--days <n>]` (default 90) reads the file and prints three tables, `Routed`, `Opened by hand` and `Origin unknown` (the line has no origin: M5a lines, and rooms opened before M5b1 and closed after), one row per task type and model: rooms, code rooms, PRs, merged, closed, open, no PR, merge rate, no-PR share, parked share, median blocks and median minutes open. A row under 5 rooms shows its counts and `too few to read`; a task type the router guessed is marked `?`. Numbers only, no request text and no `--json`.
  - **The router does not read it.** The earlier plan put a summary of outcomes into the router's prompt. The owner approved dropping it: the router picks only the task type, so a summary can only bend that choice, and that corrupts the data it is drawn from. `buildRouterPrompt` returns what it did before.
  - **Not recorded yet:** tokens, model switches and redo are later.
  - **Suggestions (M5b3, done):** `"routing": {"learn": true}` in `$MAITRE_HOME/config.json` adds a `Suggestions` section to `maitre stats`: one line per task type, a suggestion or the reason there is none. Off by default; with it off, `maitre stats` prints what it printed before. The thresholds are the provisional constants `LEARN` in `src/suggest.ts`.
    - **What counts:** only routed rooms (`via: "route"`, type not guessed) whose `tableModel` is the model they ran on, closed in the last 90 days. The window is fixed and does not follow `--days`. For each task type, only rooms on the table's current model, opened after the newest routed room of that type that ran on another model, so a table change restarts the count. Hand-opened rooms and history are never counted.
    - **Up:** at least 8 settled PRs (merged plus closed unmerged) with a merge rate under 60% suggest the next model up. On `opus` there is nothing above.
    - **Try down:** at least 15 settled PRs, a merge rate of 90% or more, none closed unmerged among the newest 10 settled, and a no-PR share under 25% suggest the next model down, as an experiment. On `haiku` there is nothing below.
    - **Target-cell check (Try down only):** before suggesting model M, look at the routed rooms of that type that ran on M in the window, under any earlier table: all of them pooled, and each run (in open-time order, an unbroken stretch of rooms on M, ended by a room on another model; on equal open times the other model's room comes first). If Up would fire on the pooled record or any run, there is no suggestion and the line says why, with the newest firing run's numbers (the pooled numbers when only the pool fires), so the table does not go sonnet, opus, sonnet on the same data, and a good older run on M cannot hide a bad newer one.
    - **The paste block:** when at least one suggestion exists, the `"routing"` key and its value (no outer braces, to paste over the one in `config.json`) with every suggestion applied, built from the table in force: `learn`, your existing overrides, and the suggested models (a suggestion equal to the shipped model removes the key). Invalid entries and unknown keys in `routing` are left out, and a line says so. Nothing writes it.
- **History as context (M5b2, done):** `maitre history import [--days <n>] [--dry-run] [--yes]` reads the owner's own interactive Claude Code sessions (`claude-desktop` or `cli`, changed in the window, not maître's rooms, not under a temp dir, quiet for 6 hours) and appends one line per session to `state/history.jsonl` (§6.5). It asks first (`--yes` skips the question), because each new session costs one Haiku call for its task type; those calls run with `--no-session-persistence`, so they leave no transcripts or sessions. The import writes nothing under the Claude config dir; Claude Code itself still updates its own caches and the counters in `~/.claude.json` on every run, as it does for the router. `maitre stats` shows these lines in their own section, `Outside maître (your picks)`, never counted with routed rooms. They are not evidence: the owner picked those models, so the numbers reflect the tasks given to them, and the router does not read them.
- **Guarantee:** the router never downgrades the model of a room in progress unless the user asks.

### 6.4 States for the lounge

The daemon computes each room's state by combining three sources, in order of trust:

1. **The room's own declaration:** `maitre status working|waiting|blocked "<text>" [--options '<json>']`. `room-AGENTS.md` tells the room to declare waits and blocks.
2. **Claude Code hook events:**
   - tool activity → working;
   - pending permission or a question to the user → needs you, with the options when the event carries them;
   - subagent event → slot;
   - advisor call → VIP (there is no hook for it: it comes from the transcript or a declaration, M5);
   - `gh pr create` → whisky.

   **Bell rule:** it only rings for a real block: pending permission, a question with options, or `maitre status blocked`. A `Stop` with no declaration becomes "ready for you to look", silently, even if the last message is a loose question.
3. **Daemon polling:** idle time (→ couch or exit, M3a), the queue (→ sidewalk, M3a), the seat release (→ parked, M3b) and `gh pr view` for rooms with a PR (CI and review notices, the merge → dance floor, M3b).

**Measured mapping** (spike 1, Claude Code 2.1.332; details and payloads in [the spike notes](spikes/2026-11-25-hooks-and-herdr.md)). `main` = an event without `agent_id`.

| Hook | Filter | Lounge state |
|---|---|---|
| `SessionStart` | a new `session_id` resets the room (lines marked `outside` belong to another session: below) | arrives, idle |
| `UserPromptSubmit` (main) | a `<task-notification>` or `<agent-message …>` prompt is a synthetic resume after a subagent | working; clears a pending block |
| `PreToolUse` | with `agent_id` = subagent activity | working (`tool_name` drives the animation); does not clear a block |
| `PermissionRequest` | `tool_name == "AskUserQuestion"` | needs you: question, options from `tool_input.questions` |
| `PermissionRequest` | any other tool | needs you: permission (`tool_input.command` / `file_path`) |
| `PostToolUse` / `PostToolUseFailure` / `PermissionDenied` | same `tool_use_id` as the block | back to working |
| `SubagentStart` / `SubagentStop` | ignore `agent_type == ""` (a phantom after every `Stop`) | guest added to / removed from the slots |
| `Stop` (main) | `background_tasks` has a `running` task | still working |
| `Stop` (main) | otherwise | ready, silently; clears a block |
| `Notification` | — | no change (the permission one is ~6 s late and generic; the idle one is unreliable); not activity either: it never resets the janitor's idle clock, makes a couch stale or aborts a close |
| `SessionEnd` | — | leaves |

**Sessions under a room's marker.** The hook tags a line with `MAITRE_ROOM`, which the room's Claude has in its environment, next to maître's `--settings`, prompt and agents in its argv. Claude Code (2.1.333 and later) runs more sessions than the one in the room's tab: its background sessions live in a `claude daemon` started from that Claude, which keeps its environment, flags and folder, so every session the user starts from inside the room (and every spare the daemon starts ahead of use) writes to the room's `events.jsonl`. Seen on the owner's machine on 02-12-2026: one room's file held six session ids, the room's own interactive one, the room's task moved to a background session, unrelated questions asked in new sessions, and a spare. One state per room folded them into one figure, flipping to whichever session spoke last, with another session's question shown as the room's block.

- **Who is the room.** The daemon inherits the environment and the argv, not the parentage: the room's Claude was a child of its `maitre room run`, while the background sessions were children of the daemon's pty hosts, under systemd. So `maitre room run` exports its own pid as `MAITRE_RUN_PID`, and the hook walks its ancestors (`/proc/<pid>/stat`, at most 16 steps, never matching pid 1): a line whose writer reaches pid 1 without passing that pid is marked `outside: true`. A line with no mark (no `MAITRE_RUN_PID`, an unreadable `/proc`, a walk that ends at a namespace edge or runs out of steps, lines written before the mark existed, a room still running from before the upgrade) is the room's, as before. Every unmarked line goes through the reducer exactly as before, so the room's own sessions across `/clear`, resumes and wakes keep their rules. A `room run` killed hard whose Claude survives makes that Claude's later lines `outside`.
- **Every other session is its own figure** (`RoomSessions`), with its own subagents and its own block, on the room's floor and keyed `<room>~<first 8 characters of its session id>` (`~` is not allowed in a room name). It is read-only: not registered, so the lounge never answers it, writes to it, wakes it or opens a tab for it, and its panel says to answer it where it runs. Its notification has no buttons. It shows only once it is seen at work (a prompt, a tool, a permission request or a subagent): a spare that is never claimed, or a lone late `Stop`, has no figure. It leaves on its `SessionEnd`. One that dies without it (a reboot, a killed daemon) is dropped when the room's run ends (`MaitreExit`) or a new one starts (`MaitreStart`, which `maitre room run` writes before every open and wake, or maître's starting note), and hidden while the room is closed or found not running (`closedAt`) unless it worked since; a guest from before the room's current opening (`createdAt`) is never shown. A `/clear` in the room's own Claude keeps the guests. A dropped guest comes back with its next working line.
- **What reads which.** Anything that types into the room's tab, picks a session to resume or describes the room reads the room's own Claude only: the lounge's answer, folder-trust and message routes, the conversation tab, `roomActivity`'s state, session and transcript (wake, park, janitor), the minutes and the wake's notes, `maitre room list`'s lounge column, the blocks counted in a close's outcome, and the `SessionStart` that an open or a wake waits for (another session starting meanwhile is no failed resume). "Is the room busy" counts every session at work: `roomActivity.lastEventAt` takes any line of the room's Claude and any working line of another session (a spare starting is not), and while another session is at work or waits on you the room is neither idle nor quiet, however long it waits (nothing probes another session's process, so one that died at work or waiting holds the room until its next run or exit; once the room's own Claude is not running the janitor goes by the room alone, or a room whose guests died in a reboot would never close), so the janitor does not close or park a room (and remove the worktree) while another session works in it. The lounge's own last-event time, which uncouches and reopens a room, counts only the room's Claude, until the janitor's next pass. The newest PR another session opened (kept after it leaves) is offered to pr-watch when the room's Claude has none, which keeps only a PR on the room's branch. The answer guard counts open permission requests in every session under the marker, because the room's tab can show another session (the owner's tab title and herdr's `agent_session` named one of the background sessions): with one open elsewhere, an answer from the lounge is refused with "several prompts are waiting". A run's end or start clears them all.
- **What this leaves.** The room's task can run in a background session (`/bg`): the room's figure then rests while a guest next to it does the work. `maitre room send` and a routed follow-up type into the tab whichever session it shows. A background session also inherits the room's prompt, so its `maitre status` lines still declare the room's state.
- **Not verified:** the ancestry was observed on one room, on Claude Code 2.1.333 and 2.1.334, whose processes are gone; how the owner started those sessions from the room's Claude (`/bg`, or a new session from its session list); a session under the marker whose folder is not the room's (all six were in the room's worktree).

**Correlating a block.** `PermissionRequest` has no `tool_use_id`, so the reducer pairs it with the most recent pending `PreToolUse` (main or subagent) that has the same `tool_name` and a deep-equal `tool_input`. The block's id is that `PreToolUse`'s `tool_use_id`, and the later `PostToolUse`/`PostToolUseFailure`/`PermissionDenied` with that id clears it. Hook events can be lost (see the spike notes), so a `PostToolUse` or `PermissionDenied` whose `PreToolUse` never arrived must be tolerated: no crash, and the room goes back to working.

- **Permission modes:** in auto mode, actions the classifier allows fire no `PermissionRequest`, and a classifier refusal fires `PermissionDenied` (read from the binary; no refusal was observed).
- **Paths that fire no hook:**
  - a denied permission;
  - Esc;
  - the folder-trust dialog;
  - the auto-mode onboarding overlay.

  The next main `UserPromptSubmit`/`Stop` or herdr's `agent_status` closes those.

### 6.5 Answering from the lounge

**M5a (done).** The panel of a room that needs you answers it through `POST /api/rooms/<room>/answer`. The route has the same checks as the other lounge POSTs:

- the token, plus the lounge's own `Origin` and `x-maitre-request: 1` for a cookie;
- a room name that passes `roomSlug(x) === x`;
- a capped body, parsed safely;
- 403 in the demo lounge, which answers on the page only.

The key recipes come from the [M5a spike](spikes/2026-11-28-m5a-prompts.md) of the real prompt screens.

- **What a block carries.**
  - A hook `PermissionRequest` sets the room's block: `kind`, `tool`, `detail`, `toolUseId`, and the questions with their `multiSelect` flag.
  - It also carries the tool's input: the Bash command, Edit's `old_string`/`new_string`, Write's content.
    - The input is filtered like other outside text: control, bidi and invisible characters become `?` (a zero-width joiner only when it does not join two emoji), and variation selectors are removed.
    - It is capped at 4 KB, with a `truncated` flag.
    - The hook keeps up to 4096 bytes of `tool_input` for `PreToolUse` and `PermissionRequest` only.
  - The question, its labels and descriptions are kept as the room wrote them, since the page sends a label back as the answer. When any of them holds a control, bidi or invisible character, the lounge sends the block filtered (`?` in their place) and marked `hidden`: it gets no buttons in the panel or the notification, and the route refuses it ("this question holds hidden or control characters; answer in the tab"), a hook question and a declared block alike, whichever option or text the request carries. Two labels told apart only by an invisible character, or one reversed by a bidi override, are never answered from the lounge. That includes two labels that differ only by a zero-width joiner or a variation selector, whitespace aside (as the route compares labels), which are otherwise kept between emoji: a joiner that forms no known emoji draws as the two emoji alone. Such a question is marked `hidden` too, with its joiners and variation selectors shown as `?`. The `detail` is always sent filtered.
- **What can be answered.**
  - **A single question that takes one option:** `{toolUseId, choice: <label>}`, or one line of text, `{toolUseId, text}`.
  - **A Bash, Edit or Write permission:** `yes-once` or `no`, nothing else. "Don't ask again" and "switch to auto mode" are never offered, and a `truncated` input takes only `no`.
  - **A declared block** (`maitre status blocked … --option …`): `{blockSince, choice}` or `{blockSince, text}`, delivered as a message (below).
  - **Everything else is refused:** "answer in the room's terminal" or "answer in the tab". That covers multi-question and multiSelect forms, other tools, and more than one open permission request at once, which answers "several prompts are waiting; answer in the tab".
- **Three checks before any key**, all of which must match. Right before the key, the room's events are read again: the block must still be the one with that `toolUseId`, with no other permission request open, and the room must not be closing. herdr's status and the screen are not read again for an option's or a permission's digit; a free-text answer reads both again between its steps (below).
  1. The room's current block has that `toolUseId`.
  2. herdr's `agent status` is `blocked`, read fresh.
  3. The prompt parsed from `pane read --source visible --format ansi` is the block's. The parser finds the box from the last full-width `─` row that is followed by a tool or question header, and compares:
     - for a question, its text and its options in order, each read by its text alone: its first row holds exactly the option's label (whitespace aside) and the rows under it, if any, its description: whitespace aside, as written or with its inline markdown marks (`**`, `__`, `*`, `_`, `~~`, backticks) dropped, or cut short with a trailing `…` after at least 8 characters of its start. Only the description is read this loosely; the label decides the digit. Colour plays no part, so every Claude Code theme reads the same. A row under the label counts as the description only when its first word (up to a plain space, U+0020: a no-break or other space does not end it) would have fit on the label's row (counting every character outside ASCII as two columns, and ending at least 3 columns short of the box's rule): otherwise it may as well be the label wrapping, and the question is refused. So a label that wraps onto a second row, in a narrow pane, is answered in the tab. One case is accepted: when the screen shows a different prompt with the same question and option count, and one of its labels holds a long run of plain spaces where it wraps, the spaces vanish at the wrap and nothing on screen shows them, so its two rows can read as a label and a description;
     - for Bash, the tool and its command, ignoring whitespace so that wrapping does not matter;
     - for Edit and Write, the file and the rows shown in the box.

  A mismatch answers "could not match the prompt on screen; answer in the tab", with `needsYou` and Open in terminal.
- **Keys.**
  - Every digit is read from the pane, never assumed: the option's digit, the first "Yes" for `yes-once`, and the row labelled `No` for `no`. A digit alone selects and confirms.
  - **Free text:**
    1. the digit of "Type something.";
    2. a re-read that the field has focus and is empty: its row holds "Type something." alone, drawn dim (SGR 2), as Claude Code draws its own placeholder while focused. Typed text is never dim, so a draft that reads exactly "Type something." is refused here, after the focus key alone. A theme that does not dim the placeholder is refused the same way ("may not have been delivered"): that is the cost of never typing into a draft, until a capture of such a theme shows what marks its placeholder;
    3. `herdr pane send-text <pane> <text>`, with the text as an argv item;
    4. a re-read that the field holds the text;
    5. Enter.

    Text with a newline, a leading `-` or hidden characters is refused.
  - No key is ever sent while herdr shows the agent idle or working.
- **Confirmation.**
  - An answer counts as delivered when, within 10 s, herdr leaves `blocked` and the prompt is gone from the visible pane, or a `PostToolUse`/`PostToolUseFailure` with the same `toolUseId` arrives.
  - maître then appends `MaitreAnswered {tool_use_id, kind, choice}` to the room's `events.jsonl`, and the reducer clears the block. A `no` on a permission leaves the room `ready`, since a denial fires no hook.
  - Anything else answers "may not have been delivered; check the room" with `needsYou`. Text that was typed but not submitted is reported as such.
- **Declared blocks.**
  - Their buttons send the option's label, or the user's text, as a message through `deliverToRoom`, under the M3 delivery rules: the input box is checked for a draft right before typing, and delivery is confirmed by `UserPromptSubmit` or answers with `needsYou`.
  - The block's identity is its `since`. Once the text may have been typed, the block is recorded with `MaitreAnswered {declared_since}` and never sent twice. The room's next prompt, or its next `Stop`, clears it.
  - Labels starting with `/`, `!`, `#` or `@` are never delivered.
  - maître's own starting notes get no buttons, except the folder-trust note (below).
- **The folder-trust dialog.** maître never answers it on its own in a worktree (`ask` scope): Claude Code records a worktree's trust on the project's main clone, so that choice is the owner's. When an open or a wake leaves a room on it, maître's starting note says so (`trust: true`, with the room's folder, `folder`), and the panel shows the folder as text with two buttons, **Trust this folder** and **No**; the desktop notification offers the same two. **No** asks to be pressed again in the panel ("Claude exits in this room"), and its notification button says so (`No (Claude exits)`). A click sends `{blockSince, trust: "yes" | "no"}` to the same answer route, under the same checks; no other body is taken on that note, and no other note takes it. Before any key, all of these must hold, and the first two are read again right before it:
  1. the room's block is still that note (its `since`), unanswered, and the room is not closing;
  2. herdr's `agent status` is `blocked`, read fresh;
  3. the dialog is on screen: its "Yes, I trust this folder" and "No, exit" option rows, and no prompt box (the phrase quoted in a brief is not the dialog);
  4. exactly one cursor (`❯`) below the dialog's top rule (a shell prompt drawn with `❯` above it does not count), on "No, exit", with "Yes, I trust this folder" the next row: the dialog's default. Only the keys proven from it are sent: `down enter` for Yes, `enter` for No. Any other screen is refused ("could not match the folder-trust dialog on screen; answer it in the room's tab"), never moved with an unproven key.

  The dialog not on screen (or herdr not `blocked`) answers 409 "the room moved on; look again", with nothing sent. Yes is confirmed when the dialog is gone and this launch's `SessionStart` arrived or herdr shows Claude idle or working; No when the room's command ended or no Claude is left in the tab. Only then is `MaitreAnswered {declared_since, kind: "trust", choice}` written, which keeps the note without buttons until the room's `SessionStart` or exit line clears it; anything else answers "may not have been delivered; check the room". Keys go out at most once per note in the lounge process: a dialog still drawn after them (a slow redraw) is never pressed again from the lounge, so a second click answers "its keys were already sent once; answer it in the room's tab". Nothing else changes: a fresh open's brief is in its command, so it arrives once trust passes, as it does when the owner answers in the tab; a request routed to a resumed room that stopped on the dialog was already reported "not sent: send it again", and still is. The route is per room and checks the room's record and its note, not the folder's scope, so a trust dialog noted for any registered room can use it.
- **One at a time.** The lounge process sends one answer and one delivery per room at a time, and one lounge runs per `MAITRE_HOME`. A message or a declared answer to a room that already has one on its way is refused at once, saying which of the two is on its way ("a message to this room is already on its way" or "an answer …"), not queued behind it, so a page that gave up waiting cannot send it twice; the page waits 75 s, longer than the lounge's worst case for a delivery.
- **The panel.**
  - Every text from the room renders as text.
  - The room leaves the bell only when the server says it was answered; nothing moves ahead of that.
  - Every block of a registered room keeps Open in terminal; a room run by hand has none (below).
- **Rooms opened by hand** (`maitre room run`) are not registered, so the routes answer them `no room named …`: they are answered in their terminal. The lounge is told which rooms are registered (`registered: true` on a room it opened and has not closed), and only those get answer buttons, the Conversation tab and the message field; a hand-run room's block is shown read-only with a note saying why, and its desktop notification offers only Open lounge. A room the lounge has no record for yet, or only an earlier opening's closed one (`closedBy` set, with lines after its close: a name opened again keeps the old record until the new one is written), is not taken for hand-run while it is still starting (sent without a `kind`, for up to 10 s from its first event, or from when a record it had goes missing; a room maître opens gets its `room.json` in that window): its panel shows its block read-only without the hand-run note, and its desktop notification waits, so a block raised then is notified once, with buttons, when the record lands, or with Open lounge only once the 10 s are over. Its panel has no Open in terminal button either: the terminal route finds a room's tab from its record, and a hand-run room has none (it runs in whatever terminal the user started it in, herdr or not), so a note says so instead. Nothing in its events names a pane the route could trust.
- **Permissions for other tools** (WebFetch, MultiEdit, NotebookEdit, an MCP tool, …) are shown read-only, with Open in terminal in a registered room: the panel offers Yes and No only for Bash, Edit and Write, the tools the route answers.
- **Outcome record.**
  - Every close path (the janitor, `maitre room close`, a merged or closed PR) appends one line to `state/outcomes.jsonl`, opened for append with mode 0600 and `O_NOFOLLOW`, through one shared appender. A line over 2 KB is refused. Past 1 MB the file is renamed to `outcomes.jsonl.1` under a lock (the older `.1` is deleted), so it holds about 1,700 to 3,400 lines; while another process holds the lock, the line goes to the current file. A failed append is a warning, never a failed close.
  - The v2 line adds `v: 2`, `typeGuessed`, `tableModel` (the table's model, which can differ from the model the room ran on), `via` (`route` or `hand`; `null` for a room opened before M5b1), `closedFinalAt`, `closedHow` (`hand`, `idle`, `stopped`, `merged` or `pr-closed`), `lastEventAt`, `parks`, `wakes`, `parkedMs`, `resumedGapMs` and `stoppedAtCloseMs`. It holds no request text, transcript, branch or PR link. M5a's v1 lines stay readable.
  - The update line: a closed code room's PR is followed for 14 days after its final close (about every 15 minutes, with no lounge event, notice or auto-wake; 10 failed `gh` or `git` checks end it, counted at most once an hour and cleared by a check that works, and so does a merge), and each change of state appends `{v: 2, update: "pr", room, createdAt, pr, prSeenAt}`. The first change is counted from the PR the close line recorded (the closing patch keeps it as `follow.lastState`, `null` for none, and a MERGED there ends the follow-up at the close), not from `pr.json`, which a check in flight at the close can still write; a room closed before that baseline existed compares against `pr.json`. The reader joins it to its close by room and `createdAt`; the newest one wins. A room with no PR on file has one looked up by branch.
  - The reader takes at most the newest 1.5 MiB of each of `outcomes.jsonl` and its `.1`, skips lines over 4 KB or malformed, and counts what it skipped.
  - The fields are `room`, `project`, `kind`, `taskType`, `model`, `createdAt`, `closedAt`, `closedBy`, `pr` and `blocks`, the number of blocks in the room's `events.jsonl` during this opening of the room (a reopened name keeps its folder and the lines of earlier openings), maître's own starting notes left out. An opening's first lines can come up to a minute before its record is written (its tab's start and the folder-trust wait), or after it, so its blocks are counted from a minute before the record's `createdAt`, and after its last `SessionStart` or starting note in that minute; wakes are included.
  - `maitre stats` reads it (§6.3). The router does not.
- **History file (M5b2).** `state/history.jsonl` is a separate file under the same bounded-file rules (0600, `O_NOFOLLOW`, one shared appender, 1 MiB rotation to `.1`, newest 1.5 MiB read per file). It is read only by `maitre stats` and the importer.
  - A line holds `v: 1`, `source`, a session key, `kind` (`code` or `scratch`), the project name, `taskType` (and `typeGuessed`), the model, `startedAt`, `lastEventAt` and the PR state. It holds no prompt, transcript, branch, path or PR link.
  - The session key is an HMAC-SHA256, with a random salt in `state/history.salt` (0600, created at the first import), of the `uuid` of the conversation's first real user line, or of the transcript's session id (its file name) when that line has none. A resumed conversation copies its earlier lines, uuids included, into a new transcript, so one conversation can have several files with the same key. Within a run the file with the latest last event is the one imported (the others count as `resumed`, and if that file is still in its quiet period the whole conversation waits); a later file of a conversation already on file adds no line; the `OPEN` follow-up reads the conversation's file with the latest last event.
  - The salt keeps the key from being recomputed from a session id or uuid. It does not make a line unmatchable: `startedAt` and `lastEventAt` are the transcript's own timestamps to the millisecond, so anyone who also holds the transcripts can match a line to its session by time.
  - A session whose PR was `OPEN` is checked again by later imports for 14 days, with `gh` only; a change appends `{v: 1, update: "pr", session, pr, prSeenAt}`.

### 6.6 Janitor

**M3a (done).** The janitor runs inside the lounge process (`maitre serve` or `maitre lounge`), every `janitor.intervalMinutes` (default 5) and once at start; `maitre janitor --dry-run` prints its decisions without acting.

- A room may close when its live state is idle (`ready` or `coffee`), its last hook event is older than `janitor.idleHours` (default 4) and nothing is pending. A room whose Claude is gone waits the same idle time, so that after a reboot the user can still walk back in.
- **Pending** for a code room, checked in its worktree:
  - uncommitted changes (`git status --porcelain`, untracked files included; the reason names up to three of them), and changes git status does not show: a file marked assume-unchanged or skip-worktree whose content on disk differs from the index;
  - an ignored `.env` or `.env.*` file, in any case (owner decision: other ignored files may go with the worktree, and the minutes list the top-level ones that went); a wholly ignored folder is walked for them up to 10,000 entries or 5 s, past which the room is pending with "could not check";
  - unpushed commits, against the branch's upstream, else `origin/<branch>`, else `origin/<base>`; with commits to count, the branch is fetched from `origin` first (best effort, without gc, at most once per room every 30 minutes; in between the remote-tracking ref as last fetched counts), so a push from another machine is seen. That fetch updates `refs/remotes/origin/<branch>` in the user's clone; `maitre janitor --dry-run` never fetches and uses the ref as it is; a merged PR whose head is the local HEAD or contains it makes the branch **landed** (squash merges, deleted remote branch);
  - an open PR for the branch (`gh pr list --head <branch> --repo <origin's owner/repo>`, so another remote never changes the answer; when an `upstream` remote exists, also `--repo <upstream>`, keeping the PRs whose head is in origin's owner: a fork workflow, where origin is the user's fork).

  The PR checks run only when `origin` is on `github.com`. A host alias in `~/.ssh/config` or a GitHub Enterprise server reads as "not GitHub": no PR is looked for, and an unpushed branch stays pending (a merged branch is not seen as landed). Without `gh` on PATH, every GitHub room stays pending with "could not check: gh not found". Both err on the safe side.
  - an open question for the user (live state `blocked`);
  - the worktree's HEAD off its branch, or a rebase, merge, cherry-pick, revert or bisect in progress;
  - commits reachable only from the worktree's own HEAD history (made on a detached HEAD and left behind);
  - for a running room, text in its input box that was never sent, or an input box that cannot be found (`herdr pane read --format ansi`; Claude Code's dim placeholder is not text): `/exit` would be typed after it, and Claude Code would submit the two as one prompt;
  - for a room herdr reports as not running whose own tab is still there, without the exit line of the run its record names: Claude's input box on that tab (herdr may have lost a live Claude), with a draft (`unsent text in its input`) or without (`its tab shows a Claude herdr does not detect`). A tab showing no input box, or a run that wrote its exit line, closes as before; `maitre room close` stops on the same reasons.

  A scratch room is pending only while `blocked` or holding unsent text. Any check that fails (git, `gh`, herdr) counts as pending, with the error as the reason.
- When closing (one closer per room, through a `state/rooms/<room>/closing` marker):
  1. Haiku writes the room's minutes from the transcript (what was asked, what was done, links, loose ends); if the call fails, the minutes are built from the task, the last steps, the last reply, the branch and its commits, marked "no summary".
  2. The minutes go to `<vault>/minutes/YYYY-MM-DD-<room>.md` (`-2`, `-3` on a clash), with front matter (`room`, `project`, `branch`, `model`, `opened`, `closed`, `closedBy`) and `[[<project>]]` / `[[<room>]]` links. The vault defaults to `$MAITRE_HOME/memory`.
  3. The room's activity is read again; any event newer than the decision aborts the close (`room became active`), and so does herdr reporting the room working or blocked: a janitor close never cuts a turn. Then the herdr tab closes, with `/exit` first for an idle room whose input box is empty; text there stops the close (the room goes to the couch, `unsent text in its input`).
  4. A code room's worktree is removed with `git worktree remove`, without `--force`, after the local checks run once more (ignored files found then and not at the decision are added to the minutes); the branch is always kept. If the removal fails, the room is still closed, and the reason goes to the log and the minutes.
  5. A scratch room's files move to `<vault>/rooms/<room>/` (never deleted; a file clash gets a suffix, and a name another program creates meanwhile is never replaced), and the empty scratch folder is removed. Across devices each entry is copied under a temporary name in `<vault>/rooms/.maitre-moving/` (listed in that folder's `<room>.json` before it is made, and only listed names are ever removed), checked whole (every path, size and link target) and only then renamed into place and removed from the scratch folder; a copy that is not whole is removed and the files stay. The vault's folders are created 0700. The roots (maître's home, the vault) may be symlinks; the folders maître makes under them may not: a symlinked `scratch/` or `worktrees/<project>` fails the path guard, and a symlinked `<vault>/rooms`, `<vault>/rooms/<room>` or `<vault>/minutes` stops the move or the minutes (minutes are also read without following a symlink).
  6. The room is marked closed (`closedAt`, `closedBy: janitor`).
- `maitre room close` by hand writes minutes too (`closedBy: user`) and keeps the worktree; unsent text in the room's input stops it, with a message, before any minutes are written. Before any destructive step, the room's folder must resolve to exactly `$MAITRE_HOME/worktrees/<project>/<room>` or `$MAITRE_HOME/scratch/<room>`; otherwise nothing is touched.
- With something pending, the room does not close: it goes to the couch (`couch: { since, reasons }` in its record), keeps running, stops counting toward capacity and shows the reasons in the panel and in `maitre room list`. A newer event makes the couch stale, and the janitor clears it on its next tick. A room whose Claude is gone is never on the couch: its reasons go to `pending: { since, reasons }` in its record, for `maitre room list`, and are dropped once they go. A room closed with minutes (`closedBy` set) shows as `closed` there.
- A close that died after its tab closed leaves its marker (with the minutes' path and the record's `createdAt`); the next close of that same opening reuses those minutes, and a reopened room gets its own.
- Every decision goes to `state/janitor.log` (JSON lines `{ ts, room, decision, reasons }`, mode 0600; an unchanged `skip` is not repeated; rolled to `janitor.log.1` past 1 MB, one rotation at a time under `janitor.log.lock`). A close by hand that another closer took over is logged there too.
- A room's record is written under a short lock (`room.json.lock`, written aside and linked into place; broken only when old and its holder is gone, checked by identity; waiting for it blocks the process for at most 2 s, then the write goes ahead without it), so a read-then-write (a probe stamping `closedAt`, a couch) never drops what another process wrote in between (a close's `closedBy`, a reopen's record); a couch or `pending` is never written on a record closed meanwhile. The closing marker records when its close started, and its heartbeat records how long the closer has been running by its own monotonic clock: a closer still alive after 2 hours of running (a call that never returns) no longer holds the room, and the next closer takes over; a suspend does not count toward it. The marker's short takeover lock is broken only when old and its holder is gone, and a closer that died mid-write leaves files beside the marker that the next closer removes.
- The lounge reads `janitor.intervalMinutes` and `pr.pollMinutes` again at every tick, so a change needs no restart. Stopping the service waits for the tick in flight (up to 60 s; a second signal exits at once), a janitor pass decides no room after the stop, and the doorman opens none.
- `maitre room close` on a name that is both queued and open removes the queue entry and closes the open room (an error after that says the entry was removed). For a name in `queue-failed.json` it removes only that entry and says the open room of that name is still open. A close that does not start says why in the log: being closed, being opened, already closed, or the room changed.

**M3b (done): seats and PRs.** The janitor also parks rooms and closes rooms whose PR ended; a PR watcher in the lounge process feeds it.

- **Who parks.** A running room on the couch (a couch that still holds) or with an open PR (its `pr.json` says OPEN), quiet for `seat.releaseMinutes` (default 30). Quiet means: live state `ready`, `coffee`, `whisky` or `couch`, herdr `idle`, and no countable event in that time. A plain idle room is not parked; it keeps running until the 4 h rule. A clean idle room is closed before the park check, so parking only ever replaces a couch.
- **Parking** runs under the room's closing marker, never during an opening. It reads the session id from the newest event that has one (none → skip), and text in the input box makes it skip and try again on the next tick; `maitre janitor --dry-run` makes the same two checks before it says `park`. A room that may park with something pending gets its couch written first, so its loose ends show while the park waits or is skipped. It records `seat: { releasedAt, session }` in the room's record first, then stops Claude the way a close does (`/exit` only into an empty input box, then the tab closes), without minutes. The worktree, the branch, the session and `pr.json` stay. If a new event arrives, a draft shows up or the marker is lost after the seat was written, the seat is taken back. A parked room does not count toward capacity. For the janitor it is idle: the 4 h rule closes it when clean (counted from its last event or its parking, whichever is earlier), and with something pending it stays parked. A seat found on a running room outside a wake is dropped.
- **Waking** (`wakeRoom`) takes an `opening` reservation and never queues: capacity is soft for wakes. It refuses while a closer holds the marker, refuses a closed or unknown room, a room whose last close did not finish (its marker left with minutes after its tab closed: woken, its next close would take those old minutes; `maitre room close` finishes it), and a room recorded in another herdr session unless it has a seat and, since, the exit line of the run the seat names (every open and wake records the `--run` id of its tab's command, and a park writes it on the seat; a seat that names none counts its session's `SessionEnd` or any exit line): a park that died between writing the seat and stopping Claude leaves a seat on a Claude that may still run there, and only reports a room that is already running (dropping a `closedAt` that a missed herdr probe left on it; the janitor does the same for every running room). It opens a new herdr tab in the room's folder and runs the same command as an open (same `--permission-mode`, `--agents`, `--settings` and model) with `--resume <session>` instead of the brief. The resume counts once a `SessionStart` with that session id arrives, then the wake waits for herdr to show the agent. A resume fails only on evidence: "No conversation found with session ID: <session>" as a whole line on screen, the session picker, the room's command ending (the exit line of this resume's own `maitre room run`, which the wake starts with `--run <id>` so a closed tab's late exit line does not count, or `room run`'s "`claude` was not found on PATH" line), a Claude herdr saw and then missed two looks in a row, or another session starting in the tab. At its deadline the wake reads the tab for that evidence: it fails a tab where no Claude runs, and names the reason of a resume that fails anyway. The tab going away under the wake is the user's refusal, not a failure: nothing more starts, the reply says "you closed its tab; wake it again when you want", and the room stays parked. `maitre room run` writes its exit line however it ends that it controls (claude exiting, a spawn error, a failure before the spawn, an unreadable brief); one killed hard, or a shell that cannot run it at all, writes nothing and is waited out like a slow start. No agent yet (a loaded machine took over 8 s to start `claude`) and a late `SessionStart` (resumes took up to about 30 s) are no evidence: the wake waits up to 60 s in all, and then the tab is kept and the room recorded as woken but still starting, with the starting note, a reply that says to check its tab, and no routed request sent. A resumed session herdr does not show within the ready time (`unseen`) is kept the same way, with an unseen mark (`MaitreUnseen`) instead of the note: only the guard below reads it, the reducer skips it and it is no activity, so the lounge does not show that room blocked. The note or mark is written before the record; when the record cannot be written, the run's exit line takes it back. From that note until herdr shows the Claude in its tab (also past the session's own `SessionStart`, which can come seconds before herdr sees it), the room is not taken for parked: `room wake`, `room open` and `room send` refuse with "still starting in its tab; if nothing is happening there, close that tab and wake it again", `room list` shows `starting — check its tab`, the router lists it as `starting`, and neither `maitre` start nor the janitor closes it or stamps it not running. That ends with the tab, with the exit line of the run the note names (every note a wake writes, and a fresh Claude's, carries its `--run` id, which the record names too; lines of other tabs, such as a late `SessionEnd` of a tab closed before or another session, do not end it, and a note that names no run keeps the older rule: any exit line, its session's `SessionEnd`, another session), or 10 minutes after the note: a start that died without its exit line (a hard kill) then leaves the room to the normal wake, which replaces that tab. The janitor's idle close is no backstop here: it never closes a room whose Claude is gone while work is pending, which a parked room nearly always has. A resumed session keeps the room's task, steps, last reply and PR link in the reducer, so the lounge and the room's notes still show them; a new session id starts from nothing, and the lounge and the notes then take the PR link from the room's own `pr.json`. The folder-trust dialog is answered only in maître's own folders; in a worktree, or with any other question on screen, the room is recorded and needs you, and a routed request is not sent (the folder-trust note can be answered from the lounge, §6.5). maître's starting note (`MaitreStatus` blocked, `starting`, with `resumes: <session>` when a wake writes it) reopens the room in the reducer on the session being resumed (a note that names no session, or another one, as a fresh `room open` of a reused name writes it, starts the room from nothing), so a resume that stops before its `SessionStart` shows blocked, with the bell, not parked. Once that room's Claude is gone the note asks nothing: the janitor does not count a block that comes only from it as "waiting on you" (a question Claude asked through its hooks before it died still counts), so the room waits the idle time and closes like any dead room, and the lounge does not take the note as a sign of life after `closedAt`, so it shows the room parked, as `maitre room list` does. When the resume fails on that evidence, the failed tab is closed and confirmed gone, and a fresh `claude` starts with a brief made of the request (or a "pick up" line) and the room's notes (task, last steps, last reply, links), fenced as data with control and bidi characters replaced, as continued minutes are; the reply says so. On success one fresh-read patch writes the new herdr ids and clears `seat`, `closedAt` and `pending`; `createdAt` stays, so the room keeps its PR. A follow-up whose wake fails or refuses answers with the wake's reason and "the request was not sent", needing you. A room whose last close did not finish is not offered for waking anywhere (`room list` says to finish it with `maitre room close`). Wakes come from a follow-up routed to the room, `maitre room wake <room>`, the lounge's **Wake** button (`POST /api/rooms/<room>/wake`, under the same Origin and header checks as the other POSTs) and `pr.autoWake`. A room whose Claude died (a crash, a reboot) and whose session is known can be woken the same way. `maitre room list` shows such a room as `parked — wake: maitre room wake <room>`, and `maitre room send` to it says to wake it. Without a seat, a room is offered for waking (by `maitre room list`, the lounge, the router and autoWake) only when its record has `resumable: true`, which every open writes and which the janitor or a wake adds to a room it finds running. A room closed by hand before M3a carries only `closedAt`, the same shape as a crash, and is left out; `maitre room wake <room>` still wakes any room asked for by name, and for a room left out whose session is known, `maitre room list` and `maitre room send` add `if its Claude crashed, wake it with: maitre room wake <room>`, since a room that died before the upgrade looks the same. A dead room is offered for as long as it stays open, however old: a crash with work pending can always be woken. A request delivered to a room (after a wake or not) and not confirmed within 10 s is watched for up to 15 s more: once the room's input box holds exactly the text maître typed (whitespace aside), a fresh probe finds the Claude idle, and a last read still shows that text, maître presses Enter once, never over other text. After that Enter the confirm window is 10 s again, plus 3 s when the box has emptied (under load the user's other prompt hooks can delay maître's hook line past 10 s), and the events are read once more before answering. If the hook line still has not come (16 s after the Enter was seen at a load of about 93), an empty box with Claude at work (Claude Code's "esc to interrupt" line right above the box, or a fresh probe finding it working) counts as delivered: maître's own Enter started that turn. An idle Claude, a pane that cannot be read, or an empty box without maître's own Enter proves nothing. Otherwise an unconfirmed delivery ends as needing you: the reply says the request may be typed in the room's input and to press Enter there, a dispatch needs you, `maitre room send` exits 3, and autoWake logs it. A busy room keeps its "will see it during this turn" reply only when its box no longer holds the text; with the text still there it takes the same path (no Enter into a working Claude, so it needs you). Right after a wake there is no such shortcut: a just-resumed Claude herdr calls working can show the typed text late, so its box is watched like an idle room's. The closing marker is checked once more right before the typing. The worst delivery waits about 40 s; the lounge reception's 240 s ceiling (counted from when the job starts, after at most 60 s waiting for the slot) and the terminal reception's 300 s Bash timeout cover a follow-up's router, wake and delivery. `maitre room open` refuses a record with a `seat` (wake it or close it first); a dead room without a seat can still be opened fresh. While a room is being opened or woken, `maitre` (the start in a terminal), which closes the stale tabs of rooms whose Claude is gone, leaves it alone: its new tab is not on its record yet. It reads the records before listing the tabs, and lists them again for a room whose record names another tab by the time it gets there (a wake that ended meanwhile). A tab create that fails after herdr made the tab (a timeout) leaves a tab whose id never came back: maître looks its label up and closes the tabs there that hold no agent.
- **PR watching.** The lounge polls on its own timer every `pr.pollMinutes` (default 2), never two polls at once (one still running after 10 minutes is told once in the journal), at most 4 `gh` calls at a time, 20 s each, through the same clean environment as the other checks. It watches code rooms that have a branch and are not closed, parked rooms included, and only when `origin` is on GitHub.
  - **Finding the PR.** A PR URL printed by a Bash command in the room is adopted when the PR's `headRefName` is the room's branch; otherwise `gh pr list --head <branch> --state all --limit 20 --repo <origin's owner/repo>` looks for it, at most every 15 minutes per room, and the newest one that fits is taken. A PR is the room's only when it is a PR into `origin`'s repository, or into `upstream`'s when that remote exists (a fork workflow), and its head is in `origin`'s owner (`headRepositoryOwner`; into upstream it must be shown): a fork's PR on a branch of the same name is someone else's. Discovery asks origin first, then upstream. A PR that was merged or closed before the room was created is never adopted (an old PR on a reused branch). The first sight is the baseline and raises no notice. The state lives in `state/rooms/<room>/pr.json` (mode 0600), and the janitor, the doorman, the lounge and the watcher itself use it only when it names the room's branch and was seen after the room was created. A `pr.json` that fails that test (one an earlier opening left, or one put there) counts as none: the watcher adopts the room's own PR and replaces the file. A fresh `maitre room open` of a name removes that file; a wake keeps it.
  - **Notices.** Each poll runs `gh pr view <url> --json state,headRefName,mergedAt,closedAt,author,statusCheckRollup,latestReviews,comments,reviewDecision`. A failing check not failing before raises `ci` (conclusion `FAILURE`, `ERROR`, `TIMED_OUT`, `CANCELLED`, `ACTION_REQUIRED` or `STARTUP_FAILURE`, or status `FAILURE`/`ERROR`; a re-run counts by its newest run, a run not started yet being the newest; a check run and a status context of the same name are two checks). A review or comment newer than the last one seen (or one more in that same second: `pr.json` keeps the keys of the feedback of the last second seen) raises `review`, unless its author is the PR's author; so does `reviewDecision` turning to `CHANGES_REQUESTED`. `pr.json` holds one notice: a review that comes in the same poll as a newly failing check rides on the `ci` notice (`CI failed: build, …; new review from <login>`), and both events still reach the journal and autoWake. The notice text holds only check names and logins, never a comment body, with control and bidi characters replaced, and is clipped. The lounge shows it as an orange balloon (no bell, no sound) with the text and the PR link in the panel, and `maitre room list` adds `; PR <kind>: <text>`. It clears on the room's next real prompt (not the autoWake line, not a brief); a merge or a close replaces it with a `merged` or `closed` notice. A `gh` failure keeps the last known state and goes to the journal once per failure kind.
  - **`pr.autoWake`** (default `false`). Off, maître never prompts a room by itself. On, a `ci` or `review` notice wakes the room if it is not running, then, under the room's closing marker and only with an empty input box, types one line: `maître PR notice (ci): <url>` or `maître PR notice (review from <login>): <url>`. Nothing from outside (no check name, no comment) goes into it, and a login that does not look like one is left out. A `ci` or `review` event that comes in the same poll as the merge or close of that PR is not told. A draft, a closing room or a failed wake is logged and skipped, without retry; the notice stays visible.
- **The PR ends.** MERGED sets `dance.until = now + pr.danceMinutes` (default 3), and the lounge shows the room on the dance floor until then while it is at rest (`ready`, `coffee`, `whisky`, the couch or parked); a room that works, waits or needs you keeps its state, and a parked dancer keeps its Wake button. After the dance, the next PR poll runs a janitor pass. The janitor closes the room with minutes if nothing is pending (a merged branch counts as landed) and the minutes get a `## Why it closed` section with `PR merged: <url>`. With something pending a running room goes to the couch, or parks, and a parked or dead room stays as it is, its reasons kept as `pending`. CLOSED without merge closes the room the same way (`PR closed without merge: <url>`), and the branch stays. A running or parked room does not wait for the idle time: herdr idle and a resting live state are enough, and the close still stops on a draft or on a new event. A dead room without a seat (a crash) still waits `idleHours` from its last event. MERGED and CLOSED are final for the watcher: it stops polling that PR.

### 6.7 Projects and worktrees

- `maitre index` scans the roots in `config/projects.roots`, which the user sets on first run. It writes `state/projects.json` with, for each repo: name, path, remote and base branch.
- The base branch defaults to the remote's `HEAD` and can be overridden per project, for example `dev`.
- Worktrees live in `~/.maitre/worktrees/<project>/<room>`, created from the local clone, without cloning again.
- The branch prefix is configurable per project (default `maitre/`), to respect each repo's convention.
- Rooms without code get no worktree and run in a scratch folder of their own.

### 6.8 Lounge

- A single page, plain JS with canvas, derived from the v5 mockup. It receives the initial state and then deltas over SSE.
- **Three views (M4, done)** on one canvas, switched without a reload:
  - **building facade**: one floor per project with an open room (running, parked, queued, couched or dancing), stacked in floor-number order with no gaps; windows in the floor's theme with silhouettes of its rooms; a floor with someone stuck blinking red with a "!"; the queue and the doorman on the sidewalk, the smokers on the roof; an elevator shaft with a call button per floor; and, on the right, the list of open floors (number, project, theme swatch), where a click rides there. Four project floors fit at the mockup's 42 px per floor; from the fifth on, the facade scrolls vertically;
  - **floor**: that project's table, slots, bar, VIP, couch, dance floor and musician, in its theme, with the "floor N theme: … ▸" button;
  - **lobby + terrace**: reception, the bell, the queue and the doorman; smokers from every floor on the roof.
- **Where agents are.** `blocked` → the lobby bell, `smoke` → the terrace, `queue` → the sidewalk, from every floor; every other state on its project's floor, with the M3b behaviour unchanged. A room without `project` belongs to the `scratch` floor, and a room whose floor doesn't exist yet waits in the lobby. A room the server has no record for yet (an open writes `room.json` just after the room's first event), or only a closed one from an earlier opening of the same name, waits in the lobby too, sent without a `kind`; if no record shows up within 10 s of its first event (or of a record it had going missing), as with a room started by hand (`maitre room run`, the replay script), the server counts it under `scratch` and sends it with `kind: scratch`. The lounge only reads that `kind`: it never guesses a floor, so a starting room never shows on the scratch floor and its alert names no project.
- **The elevator.** Clicking a floor, a call button, a row of the list or a button of the corner lift panel rides the car there on the facade with the mockup's easing, then opens that view. Only the user moves the car. An agent changing place walks to its view's lift door, disappears, and steps out at the destination's door.
- **Default view:** the facade with two or more open floors; with one, straight onto that floor; with none, the lobby. A lounge that opened with no floors switches to the default view when its first floor appears, unless the user already acted (any click on the canvas, opening the reception or typing in it) or the reception box is open, a request is in flight or a reply is held.
- The "needs you" alert shows and plays in every view: the red chip at the top rides to the lobby and opens that room's panel.
- **Wire.** The server keeps `state/floors.json` (`{ "<project>": { "floor": n, "theme": "<id>" } }`, written atomically). The SSE snapshot carries `floors: [{ project, floor, theme, locked }]`, only the open floors sorted by floor, and a `floors` event sends the same array when it changes. `POST /api/floors/<project>/theme` saves a theme, under the same checks as the other lounge POSTs: 400 for an unknown project or theme, 409 for a locked one, 403 in the demo. It writes only `floors.json`, never `config.json`. A hand-edited `floors.json` with a floor number used twice keeps the first entry's number, moves the others past the highest one, warns once and is written back. A snapshot with no `floors` field at all comes from a server older than the building (a build without a restart): the page draws the single room, everyone in it, with a hint to restart maître; a snapshot whose `floors` is present but empty is still the building.
- Opens as an app window: Google Chrome `--app=` with maître's own profile (`$MAITRE_HOME/chrome`) and `--class=maitre`. Chromium is not used, because the Ubuntu snap cannot open a profile in a hidden folder ([spike](spikes/2026-11-26-m2b-windows.md)). Without Google Chrome, the default browser opens a tab.
- Pauses drawing while the window is hidden and resumes when it comes back. Sound keeps working via events, not frames. The music pauses too (a hidden tab's throttled timers would skip most notes) and plays on from the next bar of the same song.
- **M3b states.** A parked room (a `seat`, or a dead room with a known session, a `resumable` record and no close in progress) naps on the couch, dimmed, and its panel has a **Wake** button instead of **Open in terminal**. A merged room dances on the floor until `dance.until` while it is at rest (`ready`, `coffee`, `whisky`, the couch or parked); a room that works, waits or needs you keeps its state and its bell, and a parked dancer keeps its Wake button. A PR notice is an orange balloon with three dots over the room, wherever it is, and ranks above the green check; the panel shows the kind, the text and an "Open the PR" link (only a `https://github.com/<owner>/<repo>/pull/<n>` URL is linked).

**Clean interface.**
- The lounge fills the whole window, with no title or legend at the top. Only the red "needs you" chip shows there, while a room needs you.
- One corner holds only two pixel buttons: **sound** (on/off) and **names** (always / on hover). The other holds the building's controls: the view switcher (building, floor, lobby + terrace), the lift panel with every floor, and, on a floor, its theme button.
- The model color legend sits behind a small "?" button that opens an overlay.
- The simulation buttons (block, merge, new room) exist **only in `--demo` mode**, grouped in a "demo" menu, because without real agents the scene would stand still. In real use they do not appear.

**Icon and identity.**
- **The icon is the maître himself**, who becomes the project's mascot: a 16x16 pixel-art face with slicked grey hair, a moustache, a red bow tie and a tuxedo.
  - File: a crisp-pixel SVG at `lounge/favicon.svg`, with 192/512 PNGs for the app window and the M2b `.desktop` file.
  - The same mascot appears in the README, in notifications and in the Super+M prompt.
  - The reference drawing is option C of the identity mockup.
- **Tagline: "Your agents' lounge."**
- **Logotype:** "maître" in pixel neon, Pixelify Sans 700, pink glow `#ff5fa2` and text `#ffe0ef`.
- **Palette:** lacquer `#3a130f`, gold `#d9a441`, neon `#ff5fa2`, light `#ffd45c`, ink `#140b08`, plus the model colors.
- **Fonts:** Pixelify Sans for panels, logo and prompt; Silkscreen for names and labels.

**Themes per floor.** Each floor has its own party theme, so the project is recognizable at a glance on the facade and inside the floor.
- The theme changes the skin, not the floor plan. The plan is always the same: table, slots, bar, VIP, couch and dance floor.
- What changes: wall pattern, palette, lighting, the musician's default music, and a signature piece of furniture.
- Initial themes:
  - **Chinese hall:** red lanterns, golden lattice; the v5 mockup; lounge.
  - **Neon casino:** purple carpet, signs, more slots; house.
  - **Art deco speakeasy:** dark wood, gold, piano; jazz.
  - **Tiki bar:** bamboo, torches, drinks with umbrellas; exotica.
  - **Tokyo karaoke:** blue and pink neon, a small stage with a microphone; city pop.
  - **Rooftop garden:** plants, string lights, open sky; bossa nova.
- The theme is assigned automatically the first time the project shows up: the first of `casino, deco, tiki, karaoke, garden, hall` that no open floor wears, or a stable hash of the name when all six are worn. The floor's button moves it to the next theme and saves it in `floors.json`. `projects.<name>.theme` in `$MAITRE_HOME/config.json` wins over both: the floor is sent `locked` and its button shows the theme with "set in config". An id that isn't one of the six is warned about and ignored.
- The musician's default follows the theme, one style each: `lounge` for `hall`, `house` for `casino`, `jazz` for `deco`, `exotica` for `tiki`, `citypop` for `karaoke` and `bossa` for `garden`. An unknown theme plays `lounge`.
- The lobby, the shared terrace and the `scratch` floor keep maître's own theme: Chinese hall, pink neon.
- With only one open floor, the lounge opens straight on it. The facade shows up from two floors on.
- The themes were approved in the building mockup ([docs/mockups/building.html](mockups/building.html)) before code. The demo is a building of four made-up projects (`webshop`/`hall`, `api`/`casino`, `mobile`/`deco`, `docs`/`tiki`) plus a scratch room; the README art keeps the single-room scene, captured in `?capture=1` mode.

### 6.8.1 Using it without a terminal (the four doors)

The terminal keeps working, but the user can use all of maître without opening one.

1. **Clickable reception in the lounge (M2b, done).**
   - Clicking the maître at the lobby desk opens a pixel text box; Enter sends, Esc closes.
   - The request goes via `POST /api/reception` to the daemon. **It goes straight to the router, not to the Claude reception** (owner's decision, 26-11-2026). The daemon saves the text as a request file with the same numbering as the reception hook, then runs the same code as `maitre route` and `maitre dispatch`. That takes about one Haiku call and works whether or not herdr is attached. The cost is free conversation: the box only routes requests, and listing or closing rooms stays in the terminal reception.
   - A router question comes back in a maître speech balloon and the box stays open. The answer is routed together with every earlier text of that conversation.
   - The dispatch lines show in the balloon. When the new room waits on the folder-trust question, or dispatch warned, the box stays open (`needsYou`).
   - One request runs at a time; up to three wait, and more get 429 "the maître is busy, try again", as does one that waited 60 s for the slot (it is behind a follow-up that wakes a room). A reply takes at most 240 s from when its job starts: a follow-up to a parked room runs the router (≤ 60 s), a wake (≤ 90 s) and a delivery (≤ about 40 s) in one job.
   - The new room's character walks in through the door.
   - **"Open in terminal", pulled forward from item 2.** A room's panel has a button that focuses the room's herdr tab and opens a terminal on the session (`x-terminal-emulator -e herdr --session <session>`, else `gnome-terminal`). Without it, a room blocked on a new project's folder-trust dialog could not be answered without a terminal. The service takes the display from its own environment, or else from `systemctl --user show-environment`.
   - **Cross-site requests.** A POST authenticated by cookie or ticket must carry the lounge's own `Origin` and the header `x-maitre-request: 1`, or it gets 403 and does nothing. The CLI sends the token in the `x-maitre-token` header instead, which no other website can know. Request text travels only as a file and through the router, never in a shell string.
2. **Room chat in the panel (M5a, done).**
   - **The conversation tab.** The agent panel has a **Conversation** tab with the room's latest turns, from `GET /api/rooms/<room>/conversation`.
     - The turns come from the tail of the room's transcript, at most 2 MB of it, through the existing transcript reader.
     - The newest turns are kept up to 8 KB, at most 2 KB each, filtered like other outside text.
     - The transcript is read only when it is the session's own `<session>.jsonl` under Claude Code's projects folder (`CLAUDE_CONFIG_DIR` or `~/.claude`, links resolved), and only as a regular file opened non-blocking. A FIFO cannot hang the lounge. The minutes read it the same way.
     - The path is taken only from the hook lines of the room's current session, so a late line of the session before a `/clear` cannot hide it.
     - The projects folder is the one the lounge process sees. A room whose Claude runs with another `CLAUDE_CONFIG_DIR` (one set in a shell profile that the login service does not read) has its transcript elsewhere: its conversation tab stays empty, and its minutes fall back to "no summary".
     - The page asks again every few seconds while the tab is open. The lounge parses the tail again only when the transcript changed (its file, size or time), so open tabs on a long transcript do not each read 2 MB every poll.
     - A tool call is one muted line between the turns (`who: 'tool'`: `Read <path>`, `Bash <command clipped to 80 characters>`), built from the transcript's `tool_use` blocks, filtered like the turns and counted in the same 8 KB. Rooms and sessions share this code (`src/conversation.ts`).
     - With the tab open the panel is a full-height drawer on the right (38% of the stage, 380 px at least, the whole stage when narrower), the building stays visible, and a click on another figure switches the drawer. The figure's pending prompt is pinned above the message field, with the details tab's own card. Sessions have the same tab: `GET /api/sessions/<id>/conversation` answers only a session the store knows and the registry lists live (404, 409), finds the transcript from the id alone, and reads like the room route (the token, or the cookie with `x-maitre-request`). A session's follow-up field sits at the foot of this tab.
   - **The message field.** It sends with `POST /api/rooms/<room>/message`, at most 2,000 characters, delivered like `maitre room send` through `deliverToRoom` with `herdr agent prompt`.
     - Every delivery to a room looks at its input box right before typing and refuses a draft. A box that is not drawn yet, such as Claude Code still painting after a wake, is read again for up to 5 s.
     - It is confirmed by `UserPromptSubmit`, or answers `needsYou`.
     - One delivery to a room runs at a time in the lounge process. The message field and a declared answer wait up to 12 s for that lock.
     - A room on a hook prompt refuses a message: answer the prompt first. During a declared block, the message counts as its answer.
   - The "open tab" button focuses the room's herdr tab, for whoever wants the terminal. It shipped early, in M2b, as "Open in terminal" (item 1).
   - Text read from the room is always rendered as text.
3. **Icon and global shortcut (M2b, done).**
   - **The lounge as a service.** `maitre serve` is the live lounge with no window. `maitre setup` installs it as a `systemd --user` unit, `maitre`, that starts with the graphical session (`After=` and `WantedBy=graphical-session.target`, so the herdr server it may start inherits `DISPLAY`) and restarts on failure. The unit uses `KillMode=process`, so stopping or restarting it leaves the rooms and the herdr server running. Without the unit, `maitre open` and `maitre prompt` start `maitre serve` in the background.
   - **The lounge file.** The running lounge writes `$MAITRE_HOME/lounge.json` (`port`, `token`, `pid`; mode 0600). The token is made once and kept: on exit the pid becomes 0, so a restart keeps open windows' cookies valid. A lounge counts as live when its process exists and `GET /api/ping` answers with the same pid; only then is the token sent to that port. One lounge runs per `MAITRE_HOME`: a second `maitre serve` exits 0, so the unit does not loop while a terminal lounge runs, and `maitre` reuses a live lounge instead of creating its lounge tab.
   - **Tickets.** No window gets the token in its URL. Each window opens with a ticket in its command line, valid once and for 60 s, which the page trades for the token as the usual cookie, so whoever redeems a ticket first holds the token (see the threat model in §3). `maitre open`, `maitre prompt` and `maitre` get it from the lounge (`POST /api/ticket` with the token header); `maitre lounge` issues its own. A `?key=` URL is printed only by `maitre lounge`, for its own terminal, never by `maitre serve`, whose output lands in the journal.
   - **The icon.** A "maître" `.desktop` file opens the lounge as an app (`<wrapper> open`, `StartupWMClass=maitre`); its "Open in terminal" action runs `maitre`.
   - **The quick prompt.** A global shortcut (default Super+M, configurable) runs `<wrapper> prompt`, a small pixel prompt window (about 560×180) in the center of the screen. Enter sends the request as in item 1. The window closes itself 3 s after a dispatch and stays open on a question, an error or `needsYou`. Chrome ignores size and position flags when its profile is already running, so the page sizes and centers itself. For the same reason a lounge window opened while the prompt is up inherits the prompt's size; the lounge page grows itself to 1280×800 (clamped to the work area) and centers itself when it opened smaller than 640×400, and leaves a larger window alone.
   - **Super+M is freed from GNOME** (owner's decision, 26-11-2026). GNOME binds Super+M, with Super+V, to `toggle-message-tray`. Setup removes only Super+M from that list and records the old value; `--uninstall` restores it if Super+M is still missing there. Any other binding on the chosen key makes setup skip the shortcut and name the binding that holds it.
   - **The wrapper.** The unit, the icon and the shortcut run `$MAITRE_HOME/bin/maitre`, a small script with the absolute Node path, since none of them loads nvm. When that Node or the clone is gone, it says to re-run setup (stderr, plus `notify-send` except under the service, where `Restart=on-failure` would repeat it) and exits 1. `~/.local/bin/maitre` is only a copy for the terminal.
   - **Setup rules.** Every file setup writes carries the line `# Managed by maitre setup`, and a file without it is never overwritten. The plugin's `runtime.json` is JSON and cannot hold that line: it is tracked by its SHA-256 in `installed.json` instead. Each change is recorded in `$MAITRE_HOME/installed.json`, so `--uninstall` undoes exactly that and keeps maître's data. `--dry-run` prints every action and changes nothing.
   - On GNOME the shortcut is a `gsettings` custom keybinding; in other environments, setup prints the command and [the guide](guide.md#without-a-terminal-works-today) shows how to bind it by hand.
4. **Notification with buttons (M5a, done).**
   - **When.** The lounge process sends one desktop notification per block, keyed by its `toolUseId` (a declared block by its `since`). A block is never notified twice, and blocks already there when the lounge starts are not notified.
   - **How.** It runs `notify-send --action=<key>=<label> … --wait -- <title> <body>` as an async child that it reads from stdout and always reaps: after 10 minutes, or on stop, it gets SIGTERM, then SIGKILL. It never uses `spawnSync`.
   - **The buttons.**
     - A single question asked by the hook, or a declared block of the room's Claude, gets up to 3 options as actions, plus "Open lounge".
     - A permission, a multi-question or multiSelect form, or maître's own note gets only "Open lounge".
   - **A chosen action** goes through `answerBlock`, the answer route's own checks (§6.5), so a block that moved on is refused. The result comes back as a plain notification.
   - **Fallback.** Where `notify-send --help` does not mention `--action`, or a call fails with nothing picked, it sends the plain notification it sent before M5a.
   - **Escaping.** Labels and the body are flattened and filtered, and the body is escaped for the markup notification servers read.
   - The lounge bell keeps ringing.

### 6.9 maître and firstmate

A subset of the README's [maître vs firstmate](../README.md#maître-vs-firstmate) comparison. Each firstmate cell is taken from firstmate's (or, for the dashboard, shipmate's) docs at a pinned commit (firstmate `64254de4`); every maître cell describes what maître plans to do.

| | firstmate | maître |
|---|---|---|
| Who you talk to | One liaison, the first mate, which dispatches and supervises the crew ([README](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L44)) | A reception that sends each topic to its own named room; any room can be talked to directly (M2a) |
| Cleaning up | Teardown after a task ships or reports, refusing dirty worktrees and unlanded work ([architecture](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L469)) | The same never-lose-work rule, plus a janitor that closes rooms idle for 4 h with nothing pending and writes minutes (M3a) |
| Choosing a model | A static crew harness or dispatch profiles, with an optional typed resolver ([architecture](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L367-L371)) | A routing table applied by code, with each room's outcome recorded and shown by `maitre stats` (M2a, M5b1), and your own Claude Code sessions as context (M5b2); suggestions with `routing.learn` (M5b3); tokens, model switches and redo are later |
| Always-loaded instructions | `AGENTS.md`, imported by `CLAUDE.md` ([CLAUDE.md](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/CLAUDE.md?plain=1#L2)): about 7,350 words | A reception contract capped at 1,500 words (M2a) |
| Watching the agents | The session backend's panes; shipmate, a separate project, adds a dashboard refreshed every 30 seconds where you can also answer decisions and queue tasks ([shipmate](https://github.com/bpsanti/shipmate/blob/78f90de2cb78f00cf482326ba9a15ef9ef229439/README.md?plain=1#L7-L8)) | A built-in lounge updated live over SSE (M1), where you also answer a stuck room and write to it (M5a), and every Claude Code session you start shows up too, through the plugin (M6) |

### 6.10 Every Claude Code session

**M6 (built).** A room is a session maître started. Every other session (the Claude desktop app, a terminal, a tmux pane, a herdr pane maître did not open) is the user's own, and M6 shows it in the lounge and lets the user answer its prompts there. Rooms are unchanged.

- **Two sources, one figure per session.**
  - **The registry.** Claude Code lists each live process in `~/.claude/sessions/<pid>.json`. The lounge scans it every 5 s (`/proc` for the host, the launch flags and the environment markers). Alone, it gives a coarse figure: working, waiting for you or ready (idle), with the session's name as its label (else its folder's name). It cannot say what the prompt is, so the panel says to answer in the session.
  - **The plugin.** A Claude Code plugin whose hooks hand every event to the lounge. With it a session gets the full state, the prompt itself and the buttons.
  - A session's id keys its figure (`@<session id>`), so the registry's entry and the plugin's lines fold into one. Its subagents use the subagent figures rooms already have, labelled `<session label> ↳ <type>`.
  - The floor is the indexed project the session's folder belongs to (the repository's common git directory, else a `--add-dir` folder inside a project), and the scratch floor otherwise.
- **The plugin.**
  - The repository is a one-plugin marketplace: `.claude-plugin/marketplace.json` points at `./plugin`, whose `hooks.json` registers every event in `HOOK_EVENTS` against one wrapper, `plugin/hooks/run.sh`, with a `timeout` of 10 s (600 s on `PermissionRequest` only).
  - The wrapper is POSIX `sh` and costs a session no more than a shell start when the hook has nothing to do. It drains stdin and exits when:
    - `MAITRE_ROOM`, `MAITRE_RECEPTION` or `MAITRE_ROUTER` is set (a room's hook already reports it, so a session is never counted twice);
    - `CLAUDE_CODE_ENTRYPOINT` is anything but `cli` or `claude-desktop`;
    - the runtime pointer is missing, or the Node it names is not an executable file.
  - Otherwise it runs `session-hook.mjs` with that Node. The hook is plain ESM that imports only files inside `plugin/` (the trimming it shares with the room hook is `plugin/hooks/trim.mjs`), so a plugin installed from GitHub is self-contained.
- **The runtime pointer.** `maitre setup` writes `${XDG_CONFIG_HOME:-$HOME/.config}/maitre/runtime.json` (mode 0600) holding `{v, node, maitreHome}`, in that order, in two-space JSON, because the wrapper reads `node` back with one `sed` and never `eval`s or sources it. Setup refuses a path that is not absolute or holds a quote, a backslash or a control character. The hook then finds the lounge through `$maitreHome/lounge.json` and no repository path is baked into the plugin. A relative `XDG_CONFIG_HOME` is ignored by the wrapper, the hook and setup alike.
- **The hook ↔ lounge contract.**
  1. The hook reads the runtime pointer and the lounge's port, token and pid from `lounge.json` (the same checks as the lounge's own reader, with `kill(pid, 0)`), and only from files of the user's own that neither group nor others may write. It asks `GET /api/ping?nonce=<32 hex>` and goes on only when the answer is `{app: "maitre"}` with that pid and `proof` equal to HMAC-SHA256(token, nonce), compared in constant time. Nothing carrying the token or the payload is sent to a port that did not prove it knows the token: a stale pid whose port another program holds gets nothing.
  2. Ping and POST share one budget of 300 ms. The POST is `/api/hook` with the token in `x-maitre-token` and the body `{v: 1, line}`. `v` is `HOOK_PROTOCOL`, which equals the hook's `PROTOCOL` (a test reads both).
  3. The line is the payload trimmed to the same field caps as a room's, plus `cwd`, `permission_mode` and the `entrypoint` the wrapper saw. **The prompt's text is dropped**: only `synthetic` (Claude Code's own injected prompts) is sent. A session's task is its registry name. Tool input is kept up to 4 KB for `PreToolUse` and `PermissionRequest`, since the lounge shows it to be answered, and 2 KB otherwise.
  4. The lounge trims again, whatever sent the line, and answers `{kind: "ok", prompt?}`, `{kind: "ignored"}` for a line its store refuses (§6.10, exclusions), or `409 {kind: "outdated", want}` for another protocol: the session's figure then carries the note "update maître's plugin: claude plugin update maitre@maitre" until a line of the current protocol is taken, and the hook exits at once. A malformed body is a 400; an unknown or mistyped field degrades and never throws.
  5. On a `PermissionRequest` the lounge answers with a **prompt id**, issued only after the store took the line and the registry lists the session as a live interactive process. The hook then long-polls `GET /api/hook/decision?session=…&prompt=…`. Each poll is held 25 s and answers `wait`, `gone` or `decision`; the hook asks again until 590 s have passed since it started, under the 600 s timeout. A decision belongs to the hook only once its response was written, so a poll that dies before that does not consume it.
  6. The lounge sends `{behavior: "allow"}`, `{behavior: "deny", message}` or `{behavior: "answer", label}`. The hook builds Claude Code's output itself and prints one of three things, and nothing else:
     - an allow;
     - a deny with the message;
     - for `AskUserQuestion`, an allow whose `updatedInput` is the tool's own raw input plus `answers: {<question>: <label>}`, only when the question is the only one and the label is one of its raw options.
     
     Anything that does not fit prints nothing, and the session asks in its own dialog. Every failure of the hook (a missing pointer, a lounge that is down, a timeout, a reply too large) is a silent exit 0.
- **When a prompt can be answered from the lounge.**
  - **While it is the session's current block.** The reducer pairs a prompt with its tool by `tool_use_id`, so a parallel tool's `PostToolUse` or a subagent's `Stop` does not close the wrong card. With two prompts open in one session the card shows the newer, and the older is closed.
  - **And only while the hook is there.** The prompt must have been opened or polled for in the last 35 s (25 s of hold plus 10 s). That also covers a restarted lounge (replayed prompts are read-only) and a session killed with SIGKILL.
  - **Once the session answers itself, or the prompt moves on, a decision the hook has not collected is dropped.** The lounge never prints a late click into a session, and tells the user to answer in the session ("sent, but the session has not picked it up yet; check it" when 3 s pass without the hook collecting it).
  - **What gets buttons.** The one function that decides is `answerOptions`, and the page's copy of it is held to it by shared test cases.
    - A permission for any tool except `ExitPlanMode` gets "Yes, this time" and "No", with an optional reason sent as the deny message ("Denied from the maître lounge" without one). `ExitPlanMode` needs an `updatedInput` that was not tested, so it is "approve it in the session", and so is a Bash whose input sets `dangerouslyDisableSandbox: true`.
    - The card shows every key of the input: what the room card shows (the command, the edit, the content), then `file_path` and each other key as a labelled part, so nothing "Yes" approves is off the card. A session card's input box has no height cap (rooms keep theirs), so a long line that wraps cannot push its tail out of view.
    - A permission whose input was cut at 4 KB, or whose text is longer than the card's box shows (more than 12 lines, `BOX_LINES`), gets "No" only.
    - A question with exactly one question that is not `multiSelect` gets one button per option, and no free text.
    - A multi-question form, a `multiSelect`, a question whose text or options hold hidden or control characters, a truncated question and a prompt the plugin did not describe (the registry's coarse figure) are read-only: "answer it in the session".
    - The permission buttons of rooms are narrower (Bash, Edit and Write only), because a room's answer is matched on screen. A hook answer needs no screen, so a session's permissions are not limited to those tools.
  - **Desktop notifications** for a session's prompt use the same function: "No" (no reason field), or up to three of the question's options (`MAX_CHOICES`, as for rooms), through the same answer code as the panel. "Yes, this time" is added only when the body shows the whole input: a Bash whose input holds only `command`, `description` and `timeout`, the sandbox on, the command on one line and `Bash: <command>` within the 200-character body. Any other permission (Write, Edit, MultiEdit, MCP tools, …) gets "No" and "Open lounge".
  - **A card that swaps under the pointer.** A newer prompt draws its buttons where the older one's were, so the panel ignores answer clicks for 800 ms after the session's block key changes.
- **Open and follow-up.** Both take only the session id from the page and read everything else from the registry and `/proc`.
  - **Open** brings the session's own pane forward and opens a terminal on it (the panel's **Open in terminal**). A session in a plain terminal gets a note that its window cannot be brought forward instead.
    - herdr: the session is named by the folder in `HERDR_SOCKET_PATH` (`<config>/sessions/<name>/herdr.sock`). Open runs `pane get`, then `tab focus`, then a terminal running `herdr --session <name>`. It is tab-level, not pane-level. The default herdr session's socket sits outside `sessions/`, so there is no target and no button.
    - tmux: `select-window` and `select-pane`, then a terminal running `tmux -S <socket> attach-session`. The socket must be a socket of the user's own (checked with `lstat`), or nothing is run. A tmux inside a herdr pane is a herdr session.
    - A session with two live registry entries for one id is ambiguous, and neither button is offered.
    - **The Claude desktop app has no button** (Ruling 17). Testing the `claude://` URL would have touched the owner's real desktop app, so it was not measured. The panel says that on Linux the lounge cannot open this conversation and to switch to the app.
  - **Follow-up** types the text into the session's own pane, so Claude Code takes it as the user's (Ruling FU-1; spike `docs/spikes/2026-12-03-follow-up-as-user.md`). A line written to the messaging socket is recorded as `origin: peer` and told to Claude as "another Claude session sent a message … not typed by your user", so it could never count as consent; Remote Control is cloud-only. The route no longer writes to that socket, and `message` is offered (`actionsFor`) only where `open` is: a herdr or tmux session with one live process and a target that passed its rules. The desktop app and a plain terminal get no field; the desktop panel keeps its "switch to the app" note.
    - **How.** tmux: the text on stdin to `tmux -S <sock> load-buffer -b <unique> -`, then `paste-buffer -r -d -b <unique> -t <pane>`, then `send-keys -t <pane> Enter`. No shell, argv only, and the text is in no argv (a leading `-` or a trailing `;` would be read by tmux). Unbracketed paste (no `-p`), so Claude Code does not wrap it in `<pasted_content>`. herdr: `herdr --session <name> agent prompt <pane> <text> --wait --timeout <ms>` through the environment `focusPaneTab` uses; an `agent_blocked` reply is a refusal, since herdr sends nothing then.
    - **Refused, and nothing sent, unless every check holds right before typing:** the registry entry (read again, not the store's copy) is `idle` with no `waitingFor` and is the only live one; the store's view has no block; for tmux, `#{pane_in_mode}` is `0` and `inputText` on `capture-pane -p -e` says the prompt is empty (a dim suggestion is empty; a draft is not; no input box or a vim-mode line is "cannot tell", so refused); the text has no `\r` (it submits early), no leading `!` (a shell command with no prompt), no trailing backslash (Enter becomes a newline), no leading `/` (a command; refused for now), and passes `checkMessage`. Two follow-ups to one session are never in flight at once (409).
    - **Confirmation.** After typing it polls every 250 ms for up to 6 s: a new transcript line (past the size it had before typing) of type `user`, not meta or sidechain, with no `origin` or `origin.kind` `human`, holding exactly the text; or a `UserPromptSubmit` the hook posted since, with the text (the plugin trims a prompt, so compared as trimmed). Found: `{kind:'ok', lines:['typed into the terminal as you; the session received it']}`. Not found: the same kind with "…has not shown it yet; check the session". `Enter` is never pressed again. A herdr timeout or stall may have typed it, so it goes to the same check; `agent_not_found` is "not running".
    - **Not verified.** The spike measured the keystrokes on throwaway sessions (tmux n=13, herdr n=7, all `origin.kind: "human"`); this build's tests use a fake `tmux` and `herdr`. No real Claude Code pane was driven by the lounge, a draft in a herdr pane is not read, vim mode is only the indicator on the screen, custom keybindings are not detected, and a prompt that opens between the checks is caught only by the confirmation.
- **Liveness.**
  - A session the registry lists is shown from the scan that lists it. A plugin session the registry has not listed is shown at once when the registry lists a live interactive process for it (checked on its first line), and otherwise 5 s after its first line, but only when the last scan had no live entry at all for its id: one the registry lists as not interactive (headless, print, background) is not shown, so a headless run that slipped past the wrapper does not show up. The grace and the scan are both 5 s, so a narrow race remains: a line that comes after the grace and before the first scan that lists the id as not interactive can still show it once.
  - **After a restart.** A session folded from replayed lines takes the registry's status until its next live hook line: any status but `waiting` closes a replayed block (idle closes it as a denial would), and `idle` turns a replayed `work` into `ready`.
  - A session's project and branch are looked up again every `PLACE_TTL_MS` (60 s), not only when its folder changes, so the branch label follows a checkout.
  - A session matched to the registry leaves when its entry is no longer live (pid and process start) in two scans in a row (10 s). A SIGKILL leftover is not live. A registry file that exists but cannot be read makes its pid unknown for that scan: neither a miss nor a sighting.
  - A session the registry never listed stays until its `SessionEnd`, or until 30 min pass without a line, blocked or not (it never got a prompt id, so nobody could answer it).
  - After a `SessionEnd`, a late line does not bring the figure back; a `SessionStart` does, and so does the registry listing a different process for the id (a resume whose `SessionStart` was lost).
  - At most 200 sessions are tracked.
- **Storage.**
  - The lounge is the only writer: `/api/hook` appends each stamped line to `state/sessions/<id>/events.jsonl` (mode 0600, one shared appender) and then folds it in memory. The hook has no file to write when the lounge is down, and must not create one, so what a session did while the lounge was stopped is not recorded. When the lounge starts, the registry's scan still shows the session, as a coarse figure, until its next hook line.
  - Unlike a room's file, it rotates: at 1 MiB it is renamed to `events.jsonl.1`, one kept. A desktop session can live for days.
  - At boot the lounge replays a 256 KiB tail of `.1` and then of the file, so a `SessionStart` or `SubagentStart` from before a rotation survives a restart, as long as it sits within that tail of `.1`; an older one is lost. Replayed prompts stay read-only: the board holds no open prompt for them, and a poll of the old hook finds none. The registry's next scan closes them unless it still shows the session waiting.
  - A session's folder is removed when it is not live and wrote nothing for 24 h. The file is read only at boot and never tailed.
  - The file holds what the hooks saw, trimmed as above: tool inputs (commands, paths, snippets), questions and their answers, the last assistant message (500 characters). Never the user's prompt.
- **Which sessions are left out.**
  - **Headless.** `claude -p` reports `CLAUDE_CODE_ENTRYPOINT=sdk-cli` (measured) and is dropped by the wrapper and refused by the lounge, which accepts only `cli` and `claude-desktop`. A terminal `claude` reports `cli` (measured) and the desktop app `claude-desktop` (the end-to-end test presets that value on a stream-json session and the registry then lists it as the desktop host; the real app was not run).
  - **IDE sessions** are not shown (Ruling 8): no IDE entrypoint was measured, and the safe answer to an unknown value is to drop it.
  - **Rooms, the reception and the router** (the three markers above), and any session id a room already folds, own or guest.
  - **A session working under `$MAITRE_HOME`**, which the registry scan skips too: the lounge refuses its plugin lines.
  - **Guests under a room's marker** (a session started from inside a room) stay with that room and are read-only; they keep writing to the room's file.
- **Security.**
  - `/api/hook` and `/api/hook/decision` accept only the token in the `x-maitre-token` header. The browser routes (`/api/sessions/<id>/answer`, `/open`, `/message`, and the read `/conversation`) keep the lounge's Origin, `x-maitre-request` and cookie rules. A request that carries only the cookie gets a 403 on the hook routes.
  - A session id is checked (`isSessionId`) before it becomes a path, a key or a JSON field. Actions use registry and `/proc` facts only, never a path or pane id sent by a client.
  - Session text is capped on the server and rendered as text; notification bodies escape markup; no route returns HTML. The lounge listens on 127.0.0.1 behind its token, as before.
  - The prompt id is random, and an answer must name both the session and the prompt it was shown.
  - maître writes no file of Claude Code's. Setup writes the pointer and installs the plugin with `claude plugin …` only after a yes. It leaves a pointer that another user owns, or that group or others may write and setup did not write (the hook would refuse it); one of its own that has become group- or other-writable is rewritten at 0600. `run.sh` starts the pointer's `node` only when the pointer is the user's and neither group nor others may write it, and the `node` is a regular file of the user's or root's that neither group nor others may write; and a `MAITRE_HOME` or Node path the pointer cannot hold (a quote, backslash or control character) skips the pointer with a note instead of stopping setup.
  - The lounge handles SIGHUP like SIGINT and SIGTERM, so a closed terminal still releases `lounge.json`.
  - Left for later: rotating the token at each start, isolating the cookie by port (it is the token itself, and browsers do not isolate cookies by port), and pinning the plugin's version.
- **Setup.** `./setup` never installs the plugin without a yes: `--plugin`, or `y` to the one question it asks on a terminal. `--yes` alone does not install it, and `--no-plugin` runs no `claude plugin` command at all. When `claude plugin list` shows `maitre@maitre`, every setup run without `--no-plugin` runs `claude plugin update maitre@maitre`. `--uninstall` removes the pointer (unless it was changed) but only prints `claude plugin uninstall maitre@maitre`, and prints nothing about the plugin with `--no-plugin`. A session started before the install, or an open one after it, needs `/reload-plugins`.
- **What was verified, and what was not.**
  - **A real run.** An opt-in end-to-end test (`MAITRE_E2E_CLAUDE=1`) drives a real throwaway `claude` (2.1.334, haiku) through the hook, `/api/hook`, the lounge and the answer route. Five cases passed on 2.1.334: an allow from the lounge, a deny with a reason, a follow-up through the messaging socket (that route is gone; the test now checks the refusal for a session with no pane), `claude -p` never reaching the lounge, and a terminal `claude` exporting `CLAUDE_CODE_ENTRYPOINT=cli`. It uses the real HOME for the login, so a run leaves throwaway transcript folders under `~/.claude/projects` and a folder-trust entry in `~/.claude.json` for its temporary folder; both are Claude Code's own files and the test does not remove them. The test also asserts that the real lounge file and the `claude` link are untouched.
  - **Measured: herdr 0.8.2 and tmux 3.4 "open"** (above).
  - **Not verified.**
    - The follow-up typed into a real pane: the lounge's own code was tested with a fake `tmux` and `herdr` only (above).
    - A question answered through maître's own hook on a real Claude: the end-to-end test answers permissions only, and questions were answered only in the spike, with a throwaway hook.
    - An "Open in app" for the desktop app (none ships).
    - IDE sessions, and macOS.
    - **The owner's check with real desktop-app sessions and a herdr room at once**, which is the last step of M6: the install through `./setup --plugin`, the figures per session (including a plain terminal `claude`, outside herdr and tmux), an allow, a deny and a question, the card closing when the session is answered in the app, a follow-up typed into a real tmux pane and a real herdr pane (it arrives with `origin.kind: "human"`, and the refusals hold), a try of the candidate "Open in app" URL by hand (Ruling 17; no button ships), and the lounge stopped with the sessions unaffected.

## 7. Milestones

- **M0 · Repo:** skeleton, license and the v5 mockup in `lounge/` running in `--demo` mode.
  - The README is at firstmate's level: a hero with the lounge GIF, "what is it", features, quick start (clone, `./setup`, `maitre`), how it works with a diagram, the state map illustrated with the sprites, configuration (routing, capacity, janitor, project roots), FAQ and an honest comparison with firstmate.
  - Demo room names are generic.
- **M1 · Events (done):** hook, daemon with SSE, and the lounge reading the real state of a room opened by hand (`maitre room run`, `maitre status`).
- **M2 · Rooms**, split in two by the owner on 25-11-2026:
  - **M2a · Reception and rooms (done):** `maitre` opens the herdr session with the reception and the lounge; `maitre index` builds the project index; the guarded reception captures each request to a file and runs only id-based `maitre route`/`dispatch`; Haiku classifies, code picks the model from `config/routing.json`; `room open|send|list|close` with a worktree per room; the trust dialog answered on screen, never by editing `~/.claude.json`; the lounge shows each room's project and branch.
  - **M2b · The doors (done):** `./setup` and `maitre setup`; `maitre serve` as a `systemd --user` service, with a stable `lounge.json` and one-time tickets; the clickable maître and the Super+M quick prompt, both going straight to the router; the `.desktop` app icon; and the room panel's "Open in terminal", pulled forward from M5 (§6.8.1).
- **M3 · Doorman and janitor**, split in two by the owner on 27-11-2026:
  - **M3a · Doorman and janitor (done):** `capacity` and the FIFO queue on the sidewalk (`state/queue.json`, a failed list after three failed opens), the janitor with the never-lose-work checks, the couch, minutes in the vault and `maitre janitor --dry-run`, all running in the lounge process (§6.6, §7.1).
  - **M3b · Seats, PRs and memory (done):** a couched room or one with an open PR gives up its seat and wakes with `claude --resume` (`maitre room wake`, a follow-up, the lounge's Wake button); PR watching (CI and review notices, merge dance, PR closed without merge, optional `pr.autoWake`); the router reading recent minutes, and a new room born with an old room's minutes (§6.2, §6.6, §7.1).
- **M4 · Building (done):** the facade, a themed floor per project with its theme button and `projects.<name>.theme`, the lobby + terrace, the elevator and the multi-project demo (§6.8, §7.1).
- **M5 · Answer from the lounge, and routing that learns**, split in two by the owner on 28-11-2026:
  - **M5a · Answer from the lounge (done):** panel answers to a single question, to a Bash, Edit or Write permission ("Yes, this time" and "No" only) and to declared blocks, each one sent only after the prompt on screen is matched; the conversation tab and the message field; desktop notifications with buttons; and the outcome record on every close (§6.5, §6.8.1, §7.1).
  - **M5b1 · The record (done):** the v2 outcome line, the 14-day PR follow-up, the rotation at 1 MB, and `maitre stats [--days <n>]` (§6.3, §6.5). The router's prompt is unchanged.
  - **M5b2 · The owner's table, and history as context (done):** `routing.models` in `config.json`, the table in force in `maitre stats`, `maitre history import` and the `Outside maître (your picks)` section (§6.3, §6.5).
  - **M5b3 · Suggestions (done):** an optional `routing.learn` makes `maitre stats` suggest a table change from the record and print the `routing` section to paste; nothing writes `config/routing.json` and the router is unchanged (§6.3, §7.1). Covered by unit and CLI tests; not run on real data.
- **M6 · Every session in the lounge (built; the owner's real-use check is pending):** a Claude Code plugin (`plugin/`, installed from the repository's own marketplace) hands every session's events to the lounge, which folds them with the registry's scan into one figure per session, answers its permission and question prompts through a long-poll the hook waits on (up to 590 s), notifies for them, opens the session's own herdr or tmux pane, and types a follow-up into its pane (herdr and tmux sessions only). `./setup --plugin` installs it, only with a yes, through `claude plugin`; maître writes no file of Claude Code's (§6.10). Covered by unit and integration tests, and by an opt-in end-to-end test against a real Claude Code 2.1.334 (allow, deny, a follow-up, `-p` kept out, a terminal's entrypoint); herdr 0.8.2 and tmux 3.4 "open" were measured. Not verified: whether a second follow-up to one session runs, a question answered through maître's own hook on a real Claude, any "Open in app" for the desktop app (none ships; on Linux the lounge cannot open that conversation), IDE sessions, macOS, and the owner's check with real sessions.

## 7.1 Designer's decisions (open to review)

**What M3a built.** The doorman caps active rooms at `capacity` (default 6). An active room is registered, not closed, its Claude running, not on the couch and without an open PR; queued rooms are not active. A new room past the cap waits in a FIFO queue (`state/queue.json`, changed only under `state/queue.lock`); a room being opened holds a reservation in `state/opening.json` that counts as active. The doorman runs in the lounge process on every change that can free a seat and on every janitor tick, and opens the oldest queued room. A follow-up to a queued room joins its entry (with herdr down too); queued names, and names in `queue-failed.json`, are taken for the router, and queued ones are listed among its open rooms. A follow-up or a new room for a name that is opening right now answers "opening: send it again once it is open" (needs you), a name both queued and open as another room is refused up front (the request is not sent), and a new room whose name is already open is refused rather than queued. `maitre room open` refuses a name in `queue-failed.json` until `maitre room close` removes it. An open looks for tabs under the room's label that its record does not name (an open that died before writing the record): one with a live Claude stops the open, never closed or doubled; bare ones are closed. An unreadable `state/opening.json` is moved aside (`opening.json.bad-<ms>`) and said on stderr before the next write. A failed open stamps the entry's `lastAttemptAt`, and the doorman tries that head again a minute later at the earliest, however often it is woken; three failed opens in a row move an entry to `state/queue-failed.json`, and the lounge says so in its journal and with a desktop notification. Capacity is soft: a room coming back from the couch or a PR may push the count over the cap, and new rooms wait. Cleanup follows option A (§5) as described in §6.6.

**What M3b built.** A room with a `seat` or an open PR in its `pr.json` is not active, on top of the M3a rules. The bullets below are the decisions as built; §6.2 and §6.6 have the details.

- **An inactive room gives up its seat (M3b, done).** When the room is on the couch or has an open PR and has been quiet for `seat.releaseMinutes` (default 30), its `claude` process is stopped and the seat is recorded as given up. (In M3a, a couched room or one with a PR already stopped counting toward capacity, but its `claude` kept running.)
  - The room keeps its session id, worktree, branch and PR state.
  - To wake it, maître runs `claude --resume <id>` in a new tab. This also covers a machine reboot or a crash: any room whose Claude is gone and whose session is known can be woken.
  - A new request on the topic of a parked room wakes that room and delivers the request. For a closed room, the router can create a new room that is born with the old one's minutes (`continues`).
- **After the PR is open: notify only (M3b, done).** The lounge polls CI and reviews through `gh`. When CI fails or a review or comment arrives, the room gets a notice: an orange balloon in the lounge (no bell) and a line in `maitre room list`. maître does not prompt the room on its own. `pr.autoWake` (default `false`) lets it wake the room and tell it, with a line that carries only the kind of notice, the author's login and the PR URL.
- **A merged PR (M3b, done)** with nothing else pending: the room dances on the floor for `pr.danceMinutes` (default 3) and then closes with minutes, without the 4 h wait.
- **A PR closed without merge (M3b, done)** counts as closed: the room closes with minutes and the branch stays. Local work left behind sends a running room to the couch instead; a parked room stays parked.
- **Room without code (M3a, done):** on close, the files in its scratch folder move to `memory/rooms/<room>/`, never deleted.
- **Multi-repo room:** a room can have more than one worktree (1:N). It shows on the main project's floor, with a small sign for the others.
- **The user's global rules apply in rooms**, because they are the user's own Claude Code. `room-AGENTS.md` only pins what belongs to maître: use the worktree and branch maître created, do not create another, and declare waits and blocks with `maitre status`.
- **The 5k-token target** applies to the `route` call. The reception runs with setting sources off (spike 0), so personal settings, hooks and plugins stay out; Claude Code still loads the user's and organization's `CLAUDE.md`, and the guard hook keeps it to the `maitre` allowlist. The 1,500-word ceiling applies to its contract.
- **The building got its own mockup before M4:** facade, elevator, lobby with sidewalk, and terrace, approved by the owner before code: [docs/mockups/building.html](mockups/building.html), with screenshots in `docs/mockups/building-shots/`.

**What M5b3 built.** Suggestions are described in §6.3. The thresholds are provisional constants (`LEARN` in `src/suggest.ts`), set from the 29-11 outline before any real data; the record was empty when this shipped, so nothing has run on real data. The designer's calls, for the owner to check:

1. The target-cell check applies to Try down only, not to Up. This changes the 29-11 outline. Applied to Up, the check blocks the move the data most supports: if sonnet merges under 60% and opus's older rooms merged 95%, opus's cell would fire Try down and the check would refuse opus. The flip-flop it exists to stop comes only from Try down.
2. The window counts close time, like the tables, and is fixed at 90 days whatever `--days` says, so a display flag cannot change what the rules see. The restart point and the "since" date use open time.
3. A room that ran on a model other than its `tableModel` never counts.
4. One paste block with every suggestion applied, not one per suggestion.
5. A suggestion equal to the shipped model removes the override key instead of adding it.
6. An invalid `routing.learn` warns and is off. The warning is printed by `maitre stats` only, never by `maitre route` or `maitre room open`.
7. Hand-opened rooms and history are not repeated in the section; the tables above already show them.
8. An unreadable record prints one line, `outcomes unreadable; no suggestions`, instead of a line per type.
9. Added while building: when two settled lines have the same close time, a closed-unmerged one counts as newer than a merged one, so the "none closed unmerged among the newest 10" test errs toward no suggestion.
10. Added at the final review: the target-cell check judges the model below's pooled record and also each run on its own (§6.3). Pooled only, 15 good sonnet rooms from long ago could outweigh 8 bad recent ones and let Try down go back to sonnet; runs only, a bad record split into short runs would block nothing.
11. A line closed in the future (a clock set wrong) still counts: the window has a lower bound only, as in the `maitre stats` tables, which count the same line. A known, conservative behaviour, kept.

**M3b calls for the owner to confirm.** These choices were made by the designer or the builders, not by the owner; each one is easy to change.

- **Settings and timings.** `seat.releaseMinutes` defaults to 30, `pr.danceMinutes` to 3 and `pr.pollMinutes` to 2. The PR poll has its own timer and setting rather than riding on the janitor's 5-minute tick, at most 4 `gh` calls run at once, and branch discovery for a room without a known PR runs at most every 15 minutes.
- **The lounge's look.** A parked room is the napping sprite on the couch, dimmed; its panel has a **Wake** button (`POST /api/rooms/<room>/wake`, under the same checks as the terminal button). One room wakes at a time: Wake on another room meanwhile answers that another room is waking.
- **Only couched rooms and rooms with an open PR park.** A plain idle room (ready at the bar, nothing pending) keeps its Claude running until the 4 h rule closes it. Parking every idle room after a short pause would be a product change.
- **A clean idle room closes before the park check.** Parking only replaces the couch, so a room whose loose end went away closes instead of parking first.
- **A MERGED or CLOSED close needs no quiet time.** herdr idle and a resting live state are enough, after the dance for a merge. The draft check and the new-event check still stop the close, but a room you used a minute after the dance can close if it is clean.
- **CLOSED is final, with no grace period.** A resting room whose PR was closed without merge closes on the next tick if nothing is pending. The watcher stops polling a closed PR, so a PR reopened later is not followed.
- **A PR that ended before the room was created is never adopted.** A room reopened on an old branch does not dance or close because of that branch's old merged or closed PR. A fresh `maitre room open` of a name also drops the old `pr.json`; a wake keeps it.
- **`STARTUP_FAILURE` counts as a failing check**, with `FAILURE`, `ERROR`, `TIMED_OUT`, `CANCELLED` and `ACTION_REQUIRED`.
- **Comments and reviews by the PR's author raise no notice**: that is you or the room itself. Bots and other people do. The first look at a PR is a baseline and raises none.
- **The `unseen` wake policy.** When a resumed session started (its `SessionStart` arrived) but herdr does not show its Claude within the ready time, the wake records the room as woken: the seat is cleared and the new tab is kept, with the unseen mark, so the room stays still starting (no second wake replaces that tab) without showing blocked in the lounge. The reply says "herdr does not show its Claude yet — check its tab", and a routed request is not sent. The alternative, treating it as a failure, could replace a healthy Claude that herdr registers late.
- **A late resume is kept, never replaced.** A resume with no `SessionStart` and no evidence of failure (no agent yet included) is waited for up to 60 s, then kept as still starting (like `unseen`): a slow start costs a check of the tab, where a fresh Claude would lose the room's conversation.
- **Rooms closed by hand before M3a are not offered for waking.** Their records look like a crash; only records maître stamped `resumable` (every open, and any room found running) are offered by `room list`, the lounge, the router and autoWake. `maitre room wake <room>` still wakes any room by name.
- **Wakes never queue and are soft on capacity.** A follow-up, `maitre room wake`, the Wake button or autoWake can take the count over the cap; new rooms then wait.
- **A failed resume starts a fresh Claude** with the room's notes and the request in its brief, and that brief replaces the room's `brief.md`. A resume that stops on a question counts as resumed and needs you.
- **A room recorded in another herdr session without a seat is not woken**, because its Claude may still run there; `maitre room open` is the way back.
- **`continues` is strict.** The name must already be a valid room name, the minutes must be in the same project (a scratch request cannot continue a project room, and the other way round), and it applies only to new rooms: a room that exists or is woken has its own context. A `continues` that fails is dropped silently. Minutes dated after tomorrow are ignored.
- **autoWake ignores news from a PR that ended in the same poll**: a failing check or a review that arrives with the merge or the close is not sent to the room.
- **autoWake skips a room with a draft in its input box, or one that is closing, without retry.** The notice still shows in the lounge and in `maitre room list`, but the room is not told later.
- **A merged notice's balloon shows over the dancer.** The dance already says it; the balloon could be hidden while the room dances.
- **The dance shows only over a resting room** (`ready`, `coffee`, `whisky`, the couch, parked) for `pr.danceMinutes`. A room that works, waits on something outside or needs you keeps its state, its alert and its bell; a parked room that dances keeps its Wake button.
- **After the dance, the next PR poll runs a janitor pass**, so the room closes within one poll instead of one janitor interval.
- **A dead room with a known session shows as parked** in the lounge and in `maitre room list`, and is listed to the router as `parked`, so a follow-up wakes it.
- **`maitre room open` refuses only a parked record** (one with a `seat`): wake it, or close it first. A dead room without a seat (a crash) can still be opened fresh, which drops its session and its `pr.json`; whether to refuse those too is the owner's call.
- **A failed check and a review in the same poll make one `ci` notice** that names both, since `pr.json` holds one notice.

**M4 calls for the owner to confirm.** The owner approved the building's design and its mockup; these choices were made by the designer or the builders after that, and each one is easy to change.

- **Floor entries are permanent.** A project's entry in `floors.json` is never removed, so its floor number and theme never change, even after its last room closes and others open in between.
- **The theme pick looks only at open floors.** "Used" means worn by a floor open right now: a new project takes the first theme no open floor wears, so it can repeat the theme of a closed floor, and the hash when all six are worn can repeat one too. The stored theme stays with the project for good.
- **The facade stacks the open floors in floor-number order, with no gaps.** When a floor closes, the floors above it move down a level on screen; their numbers, labels and themes stay. It fits 4 project floors plus the lobby and the roof at the mockup's 42 px per floor; from the 5th open floor on, it scrolls, and the elevator lists every floor.
- **Music: a style per theme, and the theme leads only by default.** Each theme defaults to its own style (`hall` lounge, `casino` house, `deco` jazz, `tiki` exotica, `karaoke` city pop, `garden` bossa nova), and the menu offers Off plus all six. The theme sets the style only while music is on and the user hasn't picked one by hand in the musician's menu; picking the view's own style counts as following the theme, any other style is a hand pick that holds in every view, and Off lets the theme lead again. Only a floor and the lobby set the default: the facade and a ride keep the music that is playing.
- **Agents change view through the lift door.** A room whose state moves it to another place walks to its view's lift door, disappears, and steps out at the destination's door. The car is moved only by the user; agents never call it.
- **The scratch floor is locked.** It always wears `hall` and is sent with `locked: true`: its button shows the theme with "the scratch floor keeps maître's look" and does nothing, a POST for it gets 409, and a `projects.scratch.theme` in the config is ignored.
- **Changing a floor's theme is a button, not a setting.** The floor's "floor N theme: … ▸" button cycles to the next of the six themes and saves it through `POST /api/floors/<project>/theme` into maître's own `floors.json`; it never writes the owner's `config.json`. A theme in `projects.<name>.theme` wins and locks the button ("set in config"). The facade's right column is the list of open floors and only rides there; it no longer applies a theme. The demo changes the theme on the page only.
- **The reception desk lives in the lobby.** The maître, the desk, the bell and the doorman work the lobby; on a project floor, the theme's signature piece takes the desk's spot.

**M5a calls for the owner to confirm.** The owner approved the split into M5a and M5b, and "Yes, this time" and "No" as the only permission answers (28-11-2026). The choices below were made by the designer after the builder check, or during the build, and each one is easy to change.

- **The pane confirms an answer.**
  - An answer counts as delivered when, within 10 s, herdr leaves `blocked` and the prompt is gone from the screen, or when a `PostToolUse`/`PostToolUseFailure` with the same `toolUseId` arrives.
  - A denial fires no hook, and a long tool fires `PostToolUse` only once it ends, so a hook alone could not confirm them.
  - The draft spec said 5 s and hooks only.
- **The room's own questions are answered as messages.** A declared block's button sends its label through `deliverToRoom`, with the M3 rules, and its notification shows the options too. maître's own starting notes never get buttons, except the folder-trust note: the owner answers that dialog from the panel or the notification, and only a click answers it (§6.5).
- **Forms with several questions, and multiSelect questions, stay in the terminal.** The panel shows them read-only, and their notification has only "Open lounge". Each key there moves the form on, so the screen would have to be read again between keys.
- **What you see before approving.**
  - The block carries the tool's input, filtered and capped at 4 KB: the Bash command, Edit's `old_string`/`new_string`, Write's content.
  - An input cut at the cap offers no approve button, only "No" and "Open in terminal".
  - To make room for it, the hook keeps up to 4096 bytes of `tool_input` for `PreToolUse` and `PermissionRequest` only, so those two event lines grow (R43).
- **The outcome record starts in M5a.** One line per close, on every close path, with `blocks` counted at close. maître's own starting notes are not counted. Parked and woken counts arrived with M5b1 (§6.5).
- **Free text uses `herdr pane send-text`.** herdr has no `agent send-text`.
- **A "No" from the lounge rests the room** (R44). `MaitreAnswered {choice: "no"}` on a permission sends the room to `ready` at the bar, because the denial fires no hook that would.
- **Invisible characters.**
  - The wider filter of hidden characters applies to all outside text the lounge shows, not only to block input: control, bidi and zero-width characters, the Tag block and similar become `?`.
  - Variation selectors are removed without a mark, since they cannot hide content and a `?` broke common emoji (R46).
  - R45, a worry about emoji joined with U+200D, was moot: that character was already filtered before M5a. Since that filter also marks a question `hidden`, a zero-width joiner between two emoji (Extended_Pictographic, the first maybe with its variation selector or skin tone) is now kept everywhere the filter runs: shown text, block input, the hidden check, and the text typed into a room. Anywhere else it is still replaced and still marks a question hidden. The hidden check drops variation selectors first, as the shown text does, so a question is marked hidden exactly when its shown text holds a `?`.
- **Several prompts at once are refused** (R47). With more than one open permission request (parallel subagents), every answer from the lounge is refused with "several prompts are waiting; answer in the tab": the prompt on screen may not be the block's. The cost is that parallel subagent prompts always need the tab.
- **The Edit match is exact** (R48). Replacing `old_string` with `new_string` in the old rows shown on screen must give exactly the new rows shown. This is stricter than looking for each `+` row in `new_string`, and it works on whole-line diffs.
- **A grey input box is not a draft** (R49). An input box whose text is all dim is Claude Code's suggestion, since typed text is never dim. This also lets the janitor's `/exit` through over a suggestion, which is safe.
- **Pasted text and image chips are drafts, even when dim** (R52). This is the safe side for the janitor's `/exit`.
- **Declared labels that read as commands are never delivered** (R50). An option label starting with `/`, `!`, `#` or `@` answers "answer in the tab". Text the user types is sent as typed.
- **A declared block is known by its `since`** (R51). The answer carries `blockSince`. Once a declared answer may have been typed, it is recorded as `MaitreAnswered {declared_since}` and never sent again, even if the delivery was not confirmed.
- **A `Stop` clears an answered declared block** (R54), since the room has replied. Any prompt the room receives clears a declared block too, the delivered answer included.
- **One lounge per `MAITRE_HOME`** (R53). The per-room answer and delivery locks live in the lounge process, with no claim shared across processes. A `maitre room send` from a terminal at the same moment is not locked out.
- **Notifications that need no answer don't wait** (R55). The plain fallback and the result notice run `notify-send` async, without `--wait`: the old `spawnSync` would block the lounge's event loop. `--` goes before the title and the body.
- **Rooms run by hand are answered in their terminal.** `maitre room run` rooms are not registered, so the answer, conversation and message routes answer `no room named …`.

## 8. Left to whoever builds it

- Internal structure of the TypeScript code, tests (unit tests for router, janitor and state machine) and the exact format of the state files.
- Palette and sprite details beyond the mockup, such as new hairstyles and extras.
- Exact SSE reconnection policy and `events.jsonl` replay.

## 9. Risks and spikes before M1

**Spikes 0–3: resolved on 25-11-2026.** Findings are in [docs/spikes/2026-11-25-hooks-and-herdr.md](spikes/2026-11-25-hooks-and-herdr.md).
- **Spike 0:** about 50k → 1.1k tokens with `--setting-sources "" --tools "" --system-prompt "<short>"`.
- **Spike 1:** the event table and the auto-mode capture.
- **Spike 2:** herdr answer recipes.
- **Spike 3:** hooks go only through `--settings`, which merges with the global hooks and leaves `~/.claude/settings.json` untouched. The trust dialog does block new interactive rooms; its default is "No, exit". `-p` runs are not gated by it.

The original questions:

0. **Inherited context and cost:**
   - Measure the tokens of `claude -p --model haiku "ok"` on a machine with personal plugins, MCPs and hooks.
   - Find the flag combination that zeroes that ballast for the router and the reception: `--setting-sources`, `--settings`, `--strict-mcp-config`, `--tools`, `--disallowedTools`. `--bare` does not work for subscription logins, because it only accepts `ANTHROPIC_API_KEY`.
   - Target: under 5k tokens per routing call.
1. **Hooks:** list the real events and payloads in the installed Claude Code 2.1.x: pending permission, question with options, subagent start and end (with model?), advisor use. This sets how faithful the state map can be without the room having to declare.
2. **Answering via herdr:** prove that `herdr agent prompt` and `send-keys` deliver text and a choice into a Claude Code permission prompt and a selection question, with confirmation.
3. **Per-room flags:** `--model`, `--append-system-prompt`, `--agents`, `--settings` and `--permission-mode` exist in the installed Claude Code 2.1.332. Still to confirm:
   - how to register the hook only in maître's sessions (via `--settings`), without touching the global `~/.claude/settings.json`;
   - whether the "trust this folder" dialog blocks new rooms in a worktree. firstmate has [a script just for that](https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/bin/fm-claude-trust.sh).

**Panel safety:** all text that comes from an agent (reason, options, steps) is rendered as text, never as HTML, because the panel writes into rooms.
