<p align="center">
  <img alt="maître, your agents' lounge: a neon pixel sign over a lacquered Chinese hall" src="docs/assets/banner.png" width="100%" />
</p>

<h3 align="center">Your agents' lounge.</h3>

<p align="center">
  A terminal orchestrator for Claude Code agents, with a pixel-art lounge where you watch them work.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-d9a441?style=flat-square&labelColor=3a130f" /></a>
  <a href="package.json"><img alt="Node 20 or newer" src="https://img.shields.io/badge/node-%E2%89%A5%2020-5fd39a?style=flat-square&labelColor=3a130f" /></a>
  <img alt="Platform: Linux" src="https://img.shields.io/badge/platform-Linux-5b9cf5?style=flat-square&labelColor=3a130f" />
  <a href="#roadmap"><img alt="Status: early" src="https://img.shields.io/badge/status-early-ff5fa2?style=flat-square&labelColor=3a130f" /></a>
</p>

<p align="center">
  <img alt="The maître lounge drawn as a single room, before it became a building: agents play cards, pull slot levers, smoke on the terrace, drink at the bar and dance after a merge" src="docs/assets/lounge.gif" width="100%" /><br />
  <sub>This is the single-room lounge, with the reception, the bell and the terrace in one scene. Today the lounge is a building: each project gets a floor like this one, the reception and the bell are in the lobby, the terrace is on the roof, and with two or more projects open it opens on the facade.</sub>
</p>

> [!NOTE]
> **maître is early.** What runs today is **M3a, M3b, M4, M5a, M5b1 and M5b2: run `./setup` once, then press Super+M or click the maître in the lounge, type a request, and watch the room walk in.** Each request goes to a room, a Claude Code session in its own git worktree and herdr tab, on the model the task calls for. A doorman keeps at most 6 rooms active and lines up the rest on the sidewalk, and a janitor closes rooms left idle with nothing pending, writing minutes to a markdown vault. A room on the couch or waiting on its PR gives up its Claude after 30 quiet minutes and wakes with `claude --resume` when you need it again; the lounge follows each room's PR (CI and review notices, a dance on merge), and a new room on an old topic starts with the old room's minutes. The lounge is a building: one themed floor per project, a lobby with the reception and the bell, a smoking terrace on the roof and an elevator between them (M4). `maitre` in a terminal still opens herdr with the reception and the lounge, and the demo mode and rooms opened by hand with `maitre room run` still work: those rooms go to the scratch floor. A room that needs you can be answered from its panel in the lounge or from a desktop notification, and its panel shows its conversation with a field to write to it (M5a). Every closed room leaves a line saying how it turned out, and `maitre stats` reads them (M5b1). You can override the routing table in `config.json`, and `maitre history import` adds your own Claude Code sessions to stats as context (M5b2); suggestions for the routing table (M5b3) come next. Sections below mark what is planned, and the [Roadmap](#roadmap) tracks it.

## What is it

<img alt="The maître mascot: grey slicked hair, moustache, red bow tie and tuxedo" src="lounge/favicon.svg" width="96" align="right" />

This is what maître is being built to do. Today you write requests at the reception, they land in rooms, you watch the rooms in the lounge and answer them from there, and the janitor tidies up after them; the rest arrives milestone by milestone.

Running one coding agent is easy. Running five is a juggling act: which tab had the failing test, which conversation was about the login bug, which worktree is safe to delete.

maître runs the room for you, like the maître d' of a busy lounge.

- **A reception, not a chat log.** You write every request in one place. The reception does no work itself: it sends the request to the room that already handles that topic, or opens a new one.
- **One room per topic, named for you.** Each room is a real, interactive Claude Code session in its own git worktree, named after its topic (`fix-login`, `weekly-digest`). You can walk into any room and talk to it directly.
- **The right model for the job.** A routing table maps each kind of task to a model: Haiku for reading, summarizing and naming; Sonnet for the reception, exploration and clear changes; Opus for development; Fable as the advisor before big decisions. Each closed room records how it went, and `maitre stats` shows it per task type and model.
- **A janitor that never loses work.** A room idle for 4 hours with nothing pending (no uncommitted change, no unpushed commit, no open PR, no open question, no `.env` file) closes on its own and leaves minutes in a markdown vault. Anything with loose ends goes to the couch instead, with the reason.
- **A lounge you can leave open all day.** A pixel-art building where every agent's place tells you its state at a glance, and where the one agent that needs you rings the bell.

## Features

What you can run today is marked **today**: it works with real rooms as well as in the demo. Everything else is the design, tagged with the milestone that brings it.

| | Feature | When |
|---|---|---|
| <img src="docs/assets/sprites/cards.png" width="48" alt="A working agent at the card table" /> | **Card table.** A working agent plays cards while it uses its tools. | **today** |
| <img src="docs/assets/sprites/slots.png" width="48" alt="A subagent at the slot machines" /> | **Slot machines.** A subagent pulls the lever while it works. The lever is yours to pull too, jackpot included. | **today** |
| <img src="docs/assets/sprites/musician.png" width="48" alt="The musician with his saxophone" /> | **The musician.** Click him for live, generative music in six styles, one per floor theme: **lounge**, **house**, **jazz**, **exotica**, **city pop** and **bossa nova**, each with a few songs he plays in turn. Made with WebAudio, no recordings. | **today** |
| <img src="docs/assets/sprites/bell.png" width="48" alt="An agent with a red exclamation mark, calling you" /> | **The bell.** An agent that needs you goes to the reception desk with a red "!" and a sound. Click it to see the reason and the options (in the demo, with the recommended one marked). | **today**; answer from the room's panel, from the desktop notification, or in the room's terminal (the panel's **Open in terminal** button takes you there) |
| <img src="docs/assets/sprites/ready.png" width="48" alt="An agent with a drink and a green check" /> | **Ready, quietly.** An agent that finished its turn without asking anything waits at the bar with a green check. No sound. | **today** |
| <img src="docs/assets/sprites/reception.png" width="48" alt="The maître at the reception desk" /> | **Reception and rooms.** One request box, one room per topic, automatic names, and the project found from an index of your repos. | **today**, in the terminal, by clicking the maître in the lounge, or with the Super+M prompt |
| <img src="docs/assets/sprites/routing.png" width="48" alt="Fable, the house advisor, with a cigar" /> | **Model routing** by task type, applied by code, with each room's outcome recorded and shown by `maitre stats`. | **today** by task type, outcomes recorded and shown with `maitre stats`; your own table override and history as context (M5b2); suggestions later (M5b3) |
| <img src="docs/assets/sprites/doorman.png" width="48" alt="The doorman in sunglasses" /> | **Doorman.** At most 6 active rooms at once (configurable); the rest queue on the sidewalk and walk in, oldest first, when a seat frees. | **today**; a couched room or one waiting on its PR gives up its seat and wakes with `--resume` (M3b) |
| <img src="docs/assets/sprites/janitor.png" width="48" alt="The waiter with a tray" /> | **Janitor.** Closes idle rooms with nothing pending and writes minutes to an Obsidian-compatible vault; rooms with loose ends go to the couch. | **today**; it watches PRs too (CI and review notices, the merge dance, a PR closed without merge) (M3b) |
| <img src="docs/assets/sprites/building.png" width="48" alt="The bartender" /> | **The building.** One themed floor per project, a lobby with the reception and the bell, a shared smoking terrace on the roof and an elevator. Pick a floor's theme with its button, or pin it in the config. | **today** |
| <img src="docs/assets/sprites/answer.png" width="48" alt="An agent with a coffee" /> | **Answer from anywhere.** Answer a stuck room from its panel, read a room's conversation and write to it from the same panel, or pick an option straight from a desktop notification. | **today**; forms with several answers and the options that widen permissions stay in the terminal ([what you can answer](docs/guide.md#answering-from-the-lounge-works-today)) |

## Quick start

Install, run and the full manual: [the maître guide](docs/guide.md).

## How it works

This is the design (M1 to M5); everything drawn here runs today (M5b2), and suggestions for the routing table (M5b3) are still to come. The daemon is `maitre serve`, the login service (or `maitre lounge` in a terminal), which reads the rooms' events, streams them over SSE, takes requests from the lounge and the quick prompt, runs the doorman and the janitor, watches the rooms' PRs, and sends your answers and messages to the rooms.

```mermaid
flowchart LR
  you(["You"]) -->|"request"| rec["Reception<br/>Sonnet, routes only"]
  rec -->|"maitre route"| router{{"Router<br/>Haiku + routing.json"}}
  router -->|"known topic"| roomA
  router -->|"new topic"| doorman["Doorman<br/>up to 6 active rooms"]
  doorman -->|"seat free"| roomB
  subgraph herdr["herdr session · maitre"]
    roomA["Room · fix-login<br/>Opus, own worktree"]
    roomB["Room · weekly-digest<br/>Haiku"]
  end
  roomA & roomB -->|"Claude Code hooks"| daemon[("Daemon<br/>127.0.0.1 · janitor")]
  daemon -->|"SSE"| lounge["Lounge<br/>pixel art"]
  lounge -->|"request: click the maître or Super+M"| router
  lounge -->|"answer a stuck room"| daemon
  daemon -->|"herdr keys and text"| roomA
  classDef now fill:#3a130f,stroke:#ff5fa2,stroke-width:3px,color:#ffe0ef
  class rec,router,doorman,roomA,roomB,daemon,lounge now
```

1. **You write in the reception**, a Sonnet session in herdr. It cannot do the work itself: its tools are restricted and a hook denies anything that is not a `maitre` command. A request typed in the lounge or the quick prompt skips the reception and goes to the daemon, which runs the same route and dispatch code.
2. **`maitre route` asks Haiku** where the request belongs, given the project index, the open and parked rooms and the newest minutes in the vault. Haiku picks the project, the room and the task type; code picks the model from `config/routing.json`.
3. **A known topic goes to its room.** A new topic gets a new room: a worktree on a `maitre/<room>` branch, a herdr tab, and `claude` started with a short brief. If six rooms are already active, it waits in line on the sidewalk until the doorman has a seat.
4. **Every room reports through Claude Code hooks.** One small hook forwards each event to the daemon and never blocks the agent. Rooms can also declare `maitre status waiting|blocked`.
5. **The daemon pushes state to the lounge over SSE.** Answers and messages you give in the lounge, or from a desktop notification, go back to the room through herdr. Before an answer, maître reads the room's screen to check that it still shows the prompt you answered; before a message, that its input box holds no draft.

The lounge server listens on `127.0.0.1` only and requires a random token. Windows open with a one-time ticket that the page trades for the token as a cookie, and a request that opens a room or a terminal must come from the lounge's own page (its `Origin` and a custom header are checked), so another website cannot send one. Text coming from agents is always rendered as text, never as HTML. maître assumes no other people have accounts on your machine; see [Who maître trusts](docs/guide.md#one-step-setup-works-today).

The full design, including the open spikes, is in [docs/design.md](docs/design.md).

## The lounge

The lounge is the point. It is pixel art drawn entirely by code: no sprite sheets, no third-party assets. It uses the [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen) fonts, both under the SIL Open Font License.

**Today** the lounge is a building at night, with three views:

- **The building**, the facade: one lit floor per project with an open room, stacked in floor order, each with its theme in the windows and the silhouettes of its rooms. A floor with a room that needs you blinks red with a "!". The sidewalk holds the queue and the doorman, and the roof holds the smokers. The list on the right names the open floors: click a row, a floor or its call button to ride the elevator there. Four project floors fit; from the fifth on, the facade scrolls (the mouse wheel, or a ride).
- **A floor**, one project's rooms: the **card table**, the **slot machines**, the **bar** with coffee for newcomers and whisky for deliveries, the **moon gate** where Fable, the house advisor, holds court with a cigar, the **couch**, the **dance floor** under a mirror ball, and the **musician**, who plays the floor's own style or another on request. Every floor has the same plan in its own party theme.
- **The lobby + terrace**, the places every floor shares: the **sidewalk queue** behind a velvet rope, watched by the doorman; the **reception desk**, where the maître takes requests and rings the bell for the rooms that need you, from every floor; and, on the roof, the **terrace** for rooms waiting on something outside.

**The elevator.** On the facade, the car rides the shaft to the floor you click, then its doors open on that view. The **lift** panel in the corner lists every floor, from the terrace (R) to the lobby (L), and rides there from any view. Only you move the car. A room whose state takes it to another place walks to its lift door, disappears, and steps out at the other end: a room that needs you goes down to the bell, and goes back up to its table once you answer.

**Which view opens.** With two or more open floors the lounge opens on the facade; with one, straight on that floor; with none, in the lobby. A lounge that opened empty moves to that view when its first floor appears, unless you already did something there: a click in the scene, or a request typed to the maître, keeps you where you are. The red **needs you** chip at the top shows in every view: click it to ride to the lobby with that room's panel open.

**Themes.** Each floor wears a party theme, so you recognize a project at a glance: Chinese hall (`hall`), neon casino (`casino`), art deco speakeasy (`deco`), tiki bar (`tiki`), Tokyo karaoke (`karaoke`) and rooftop garden (`garden`). The theme changes the wall, the palette, the light, one signature piece and the musician's default music (lounge in the hall, house in the casino, jazz in the speakeasy, exotica at the tiki bar, city pop at the karaoke and bossa nova in the garden); the plan of the floor never changes.

- A project gets its floor and its theme the first time it has a room: the next floor number, and the first of `casino`, `deco`, `tiki`, `karaoke`, `garden` and `hall` that no open floor wears (a hash of its name when all six are taken). Both stay with the project for good, so a project whose rooms all closed comes back on the same floor with the same theme.
- The **"floor N theme: … ▸"** button on a floor moves it to the next theme and saves it. A theme pinned with [`projects.<name>.theme`](docs/guide.md#configuration) shows "set in config" instead, and the button does nothing.
- Rooms without a project share the **scratch** floor, which keeps maître's own Chinese hall, like the lobby and the terrace. So do rooms you start by hand with `maitre room run`, after about 10 seconds in the lobby.
- The musician follows the floor's theme while music is on, unless you picked a style by hand in his menu; a hand pick holds in every view. The facade keeps whatever is playing.

The interface stays out of the way. The stage fills the window; one corner holds **Sound** and **Names** buttons and a **?** that opens the model color legend, the other the view switcher (**building**, **floor**, **lobby + terrace**) and the lift panel. The **demo** menu shows up only with `--demo`. The lounge also speaks Portuguese: `--lang pt-BR`.

**Model colors** tell you who is working:

<p>
  <img alt="Haiku" src="https://img.shields.io/badge/Haiku-5fd39a?style=flat-square" />
  <img alt="Sonnet" src="https://img.shields.io/badge/Sonnet-5b9cf5?style=flat-square" />
  <img alt="Opus" src="https://img.shields.io/badge/Opus-a77bf0?style=flat-square" />
  <img alt="Fable" src="https://img.shields.io/badge/Fable-f2c03a?style=flat-square" />
</p>

## States

**The place tells the state.** You never read a status line: you look at where the agent is. The sidewalk, the bell and the terrace are shared by every floor; every other place is on the room's own floor. The demo plays every state with simulated agents. Real rooms drive the queue, the coffee, the cards, the slots, the terrace, the bell, the bar, the whisky, the couch, the dance floor and the exit; Fable (M5) arrives later.

<p align="center">
  <img alt="The lounge states, one character each: queued, coffee, cards, slots, smoking, visiting Fable, the house advisor, the bell, ready, whisky, dancing and napping" src="docs/assets/states.png" width="100%" />
</p>

| State | Where | What the agent does | Sound |
|---|---|---|---|
| Queued, waiting for a seat | Sidewalk, outside the lobby | Waits behind the rope for the doorman | |
| New room, planning | Bar | Drinks coffee | |
| Working | Card table | Plays cards, one per tool used | |
| Subagent at work | Slot machines | Pulls the lever | |
| Waiting on something outside | Terrace, on the roof | Smokes while CI, a build or a bot runs | |
| Consulting Fable | Moon gate | Talks to the house advisor | |
| House advisor | Moon gate | Fable himself, with a cigar | |
| **Needs you** | Reception desk, in the lobby | Rings the bell, with a red "!" overhead | **bell** |
| Ready for you to look | Bar counter | A colorful drink and a green check (clicking shows the room's task and last steps) | none, on purpose |
| Delivered, waiting for merge | Bar | Whisky | |
| Merged! Celebrating | Dance floor | Dances, then leaves (the demo adds fireworks) | fanfare in the demo |
| Parked with a pending item | Couch | Naps until the loose end is resolved | |
| Gave up its seat | Couch, dimmed | Sleeps until a follow-up or **Wake** brings it back with its session | |
| A PR notice (CI failed, a new review) | Where it is | An orange balloon with three dots; click for the notice and the PR link | none, on purpose |
| Leaving | Door | Walks out | |

Outside the terrace, smoke is only atmosphere: each agent has a random smoking habit and lights up now and then in the queue, at the table or on the couch. It never changes the state. On the terrace, everyone smokes.

The bell rings only for a real block: a pending permission, a question with options, or a room that declares itself blocked. Start rooms with Claude Code's `--permission-mode auto` (after `--`), so routine actions go through and only risky ones and questions ring the bell.

## Configuration

Every setting is in [the guide](docs/guide.md#configuration).

## maître vs firstmate

maître exists because of [firstmate](https://github.com/kunchenguid/firstmate), the agent distro that turns one conversation into a crew of agents, and [shipmate](https://github.com/bpsanti/shipmate), the dashboard that showed how good it feels to *see* that crew. maître borrows their best ideas and makes a different bet: a room per topic, routing by code, and a lounge that is part of the product.

Every firstmate cell below comes from firstmate's (or, for the dashboard, shipmate's) docs, linked at the commit that was checked. maître cells marked *planned* do not exist yet.

| | firstmate | maître |
|---|---|---|
| Who you talk to | One liaison: you talk only to the first mate, which dispatches and supervises the crew ([README][fm-features]) | A reception that sends each topic to its own named room, and any room you can talk to directly (M2a) |
| Cleaning up | Teardown after a task ships or reports, refusing dirty worktrees and unlanded work ([architecture][fm-teardown]) | The same never-lose-work rule, plus a janitor that closes rooms idle for 4 h with nothing pending and writes minutes (M3a) |
| Choosing a model | A static crew harness or dispatch profiles, with an optional typed resolver ([architecture][fm-dispatch]) | A routing table applied by code (M2a), with each closed room's outcome (task type, model, PR merged or not, parks, blocks, time open) recorded and shown by `maitre stats`; tokens, model switches and redo are later (*suggestions planned, M5b3*) |
| Always-loaded instructions | `AGENTS.md`, imported by `CLAUDE.md` ([CLAUDE.md][fm-claude]): about 7,350 words at the checked commit | A reception contract capped at 1,500 words, about 600 today (M2a); your own `CLAUDE.md` files still load into it |
| Watching the agents | The session backend's panes; shipmate, a separate project, adds a dashboard refreshed every 30 seconds where you can also answer decisions and queue tasks ([shipmate][sm]) | A built-in lounge updated live over SSE (M1), where you also answer a stuck room and write to it (M5a) |
| Harnesses | Claude Code, Grok, Pi, Codex, OpenCode, Cursor and more ([README][fm-req]) | Claude Code only |
| Session backends | tmux by default, herdr, and experimental ones such as Zellij, cmux and Orca ([README][fm-crew], [backends][fm-backends]) | herdr only |
| Platforms | macOS and Linux ([README][fm-top]) | Linux; macOS later |
| Maturity | Shipping today, with a large [test suite][fm-tests] | Early: the reception, rooms in worktrees and the lounge (M2a), the setup, login service and quick prompt (M2b), the doorman and the janitor (M3a), parking, PR watching and the router's memory (M3b), the building (M4), answering from the lounge (M5a), the record and `maitre stats` (M5b1), the owner's table and history as context (M5b2) |

If you need many harnesses, many backends, macOS, or a mature tool today, use firstmate. If you live in Claude Code and herdr and want each topic in its own room with a lounge to watch, maître is being built for you.

[fm-top]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L1-L19
[fm-features]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L44
[fm-crew]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L45
[fm-backends]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L145-L147
[fm-req]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/README.md?plain=1#L62
[fm-teardown]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L469
[fm-dispatch]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/docs/architecture.md?plain=1#L367-L371
[fm-claude]: https://github.com/kunchenguid/firstmate/blob/64254de47a2989add6412949e98c36e3964b24aa/CLAUDE.md?plain=1#L2
[fm-tests]: https://github.com/kunchenguid/firstmate/tree/64254de47a2989add6412949e98c36e3964b24aa/tests
[sm]: https://github.com/bpsanti/shipmate/blob/78f90de2cb78f00cf482326ba9a15ef9ef229439/README.md?plain=1#L7-L8

## FAQ

**Does it work today?**
Yes. After `./setup`, Super+M or a click on the maître in the lounge sends a request to a room in its own worktree, and the lounge shows the rooms live; in a terminal, `maitre` opens the reception in herdr. It also has a demo mode with simulated agents. The doorman and the janitor run too (M3a). Parking, waking with `--resume`, PR watching and the router's memory run too (M3b). The lounge is the building, with a floor per project (M4), and you can answer a stuck room, read its conversation and write to it from its panel, or answer from a desktop notification (M5a). Each closed room's outcome is recorded and `maitre stats` shows it (M5b1). You can override the routing table in `config.json`, and `maitre history import` adds your own sessions to stats as context (M5b2); suggestions for the routing table (M5b3) are the roadmap.

**Why herdr and not tmux?**
herdr gives each room a real tab you can walk into, plus the `agent prompt`, `send-keys`, `send-text` and `read` commands the lounge uses to answer a stuck room after reading its screen (the [spike](docs/spikes/2026-11-28-m5a-prompts.md) has the details). v1 targets one session manager to stay small.

**Why only Claude Code?**
Rooms are your own Claude Code sessions: your skills, plugins and global rules keep working inside them. Other harnesses are a non-goal for v1.

**Will the janitor delete my work?**
No. A room closes only when nothing is pending: no uncommitted change or untracked file, no ignored `.env` file, no unpushed commit, no open PR, no question waiting for you, no worktree off its branch or in the middle of a rebase or merge, and no commit that lives only in the worktree's history (the full list is in [The doorman and the janitor](docs/guide.md#the-doorman-and-the-janitor-works-today)). A check that fails counts as pending. The worktree is removed with `git worktree remove`, never `--force`, the branch always stays, and a scratch room's files move to the vault. Anything else goes to the couch, with the reason shown. Run `maitre janitor --dry-run` to see what it would do before it does it.

**Does the lounge load anything from the internet?**
No. The server binds to `127.0.0.1`, the lounge needs its token (a window gets a one-time ticket that becomes a same-site cookie), and the art and music are generated by code in your browser.

**Where does the music come from?**
It is generated live with WebAudio. Each of the six styles has a few songs, each with its own tempo, chords and tune; the musician plays a song to its end, then the style's next one. The grooves, fills and solos vary on the fly. No recordings, so no copyright.

**Why "maître"?**
The maître d' greets you at the door, finds you the right table and keeps the room running. He is also the mascot: grey slicked hair, a moustache, a red bow tie.

## Roadmap

- [x] **M0 · The lounge:** repo, CLI with a token-gated local server, the pixel lounge in demo mode, music, agent panel, slot machines, English and Portuguese.
- [x] **M1 · Events:** the Claude Code hook, `maitre room run` and `maitre status`, the daemon, and the lounge showing real rooms over SSE.
- [x] **M2a · Reception and rooms:** `maitre` and `maitre index`; the guarded reception and the Haiku router; rooms in herdr with their own worktrees and the model their task calls for; each room's project and branch in the lounge.
- [x] **M2b · The doors:** `./setup`, a clickable maître in the lounge, the app icon, the lounge as a login service, the Super+M quick prompt, and an **Open in terminal** button on each room.
- [x] **M3a · Doorman and janitor:** the sidewalk queue and the 6-room cap, the janitor that closes idle rooms with nothing pending and couches the rest, minutes in a markdown vault, and `maitre janitor --dry-run`.
- [x] **M3b · Seats, PRs and memory:** a room on the couch or with an open PR gives up its seat after 30 quiet minutes and wakes with `claude --resume` (`maitre room wake`, a follow-up or the Wake button); PR watching through `gh` (CI and review notices, the merge dance, a PR closed without merge, optional `pr.autoWake`); and the router reading recent minutes, so a new room on an old topic starts with them. Covered by the test suite and checked end to end on a real Claude Code and herdr. A known snag: a status line script that writes a file in the worktree leaves the room's tree dirty, so a merged room can stay on the couch instead of closing.
- [x] **M4 · The building:** the facade with a floor per project, six party themes with a theme button and `projects.<name>.theme`, the lobby + terrace with the reception, the bell, the queue and the smokers, and the elevator; rooms ride the lift between their floor, the bell and the terrace, and the demo is a building of four made-up projects.
- [x] **M5a · Answer from the lounge:** answer a stuck room from its panel (a question with one answer, by option or in your own words; "Yes, this time" or "No" to a Bash, Edit or Write permission; the room's own `maitre status blocked` question), only after checking the prompt on its screen; a conversation tab with the room's latest turns and a field to write to it, never over a draft; desktop notifications with option buttons that go through the same checks; and an outcome line for every closed room. Covered by the test suite. Checked end to end on a real Claude Code and herdr for the message field and its draft guard, the conversation, and the room's own questions (answered from the panel and from a notification, stale answers refused); the check of question and permission answers on a real prompt is still pending.
- [x] **M5b1 · The record:** every close writes a fuller outcome line (how it closed, parks and wakes, routed or by hand, the table's model), the PR of a closed code room is followed for 14 days, the file rotates at 1 MB, and `maitre stats [--days <n>]` prints per task type and model how rooms turned out: counts, merge rate, rooms with no PR, parked share, median blocks and time open, with a row under 5 rooms marked too few to read. Covered by the test suite, including an end-to-end test from opening a room to its stats in an isolated sandbox; not checked against a real Claude Code and herdr.
- [x] **M5b2 · The owner's table, and history as context:** `routing.models` in `config.json` overrides the routing table entry by entry, and `maitre stats` prints the table in force; `maitre history import [--days <n>] [--dry-run] [--yes]` classifies your own Claude Code sessions, one Haiku call each after you say yes, into `state/history.jsonl` (one line per conversation under a hashed key, no prompt text), and stats shows them apart under `Outside maître (your picks)`. Covered by the test suite, including an isolated end-to-end import; the `--no-session-persistence` flag and `gh`'s not-found texts were checked against the real tools, but the import itself was not run against a real Claude Code.
- [ ] **M5b3 · Suggestions:** an optional `routing.learn` lets maître suggest a change to the routing table from the record; nothing writes the table, and the router's prompt does not change. Tokens, model switches and redo are later still.

## Credits

- [firstmate](https://github.com/kunchenguid/firstmate), for the agent distro and the crew working in worktrees.
- [shipmate](https://github.com/bpsanti/shipmate), for showing what a live view of the crew can feel like.
- [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen), under the SIL Open Font License.

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
