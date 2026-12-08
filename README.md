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
  <sub>The lounge as it began, one room with everything in it. Today it is a building: a floor per project, the reception and the bell in the lobby, the terrace on the roof.</sub>
</p>

> [!NOTE]
> **maître is early.** It runs on Linux, with Claude Code. Its rooms live in herdr, and an optional plugin shows the Claude Code sessions you start yourself too. Nothing else yet. It was tested with Claude Code 2.1.337 and herdr 0.8.2. maître reads Claude Code's screen, so a new Claude Code version can break it: 2.1.337 changed the input box and broke that reading once, fixed in [#72](https://github.com/danielrdg/maitre/pull/72). What works today and what is still to come are in the [Roadmap](#roadmap).

## What is it

<img alt="The maître mascot: grey slicked hair, moustache, red bow tie and tuxedo" src="lounge/favicon.svg" width="96" align="right" />

*Bonsoir. A table for five agents?*

Running one coding agent is easy. Running five is a juggling act: which tab had the failing test, which conversation was about the login bug, which worktree is safe to delete.

maître runs the place for you, like the maître d' of a busy lounge. You tell him what you need at the reception, and he seats it: with the room that already handles that topic, or in a new room with its own git worktree and the model the job calls for. Then he keeps the evening going. He lets the queue in when a room frees up, tidies up after the rooms that are done, and rings the bell only when a guest truly needs you.

- **A reception, not a chat log.** Every request goes in one place. The reception never does the work itself: it routes.
- **One room per topic, named for you.** Each room is your own interactive Claude Code session (`fix-login`, `weekly-digest`), with your skills and rules. Walk in and talk to it whenever you like.
- **The right model for the job.** Haiku for quick lookups, Sonnet for exploring and clear changes, Opus for building and deciding. Code applies the table, you can override it, and `maitre stats` shows how each pairing turned out.
- **A janitor that never loses work.** A room closes only when nothing is pending: no uncommitted change, no unpushed commit, no open PR, no question for you. Anything with loose ends naps on the couch instead, with the reason.
- **A lounge you can leave open all day.** Where an agent stands tells you what it is doing, so you read the room at a glance.
- **A pass before every merge.** Each PR a room opens is checked on the running product by a fresh verifier, then by a gate written in code, and only then merged. See [The pass](#the-pass).

## Features

| | |
|---|---|
| <img src="docs/assets/sprites/cards.png" width="48" alt="A working agent at the card table" /> | **The card table.** A working agent plays cards while it works. |
| <img src="docs/assets/sprites/slots.png" width="48" alt="A subagent at the slot machines" /> | **The slot machines.** A subagent pulls the lever while it works. The lever is yours to pull too, jackpot included. |
| <img src="docs/assets/sprites/musician.png" width="48" alt="The musician with his saxophone" /> | **The musician.** Click him for live, generative music: lounge, house, jazz, exotica, city pop and bossa nova, a few songs each. Made with WebAudio, no recordings. |
| <img src="docs/assets/sprites/bell.png" width="48" alt="An agent with a red exclamation mark, calling you" /> | **The bell.** An agent that needs you walks to the reception desk with a red "!" and rings, so you hear it from anywhere in the building. |
| <img src="docs/assets/sprites/ready.png" width="48" alt="An agent with a drink and a green check" /> | **Ready, quietly.** An agent that finished its turn without a question waits at the bar with a drink and a green check. No sound. |
| <img src="docs/assets/sprites/reception.png" width="48" alt="The maître at the reception desk" /> | **Reception and rooms.** One request box, one room per topic, names picked for you, and the project found in an index of your repos. Type in the terminal, click the maître in the lounge, or press Super+M. |
| <img src="docs/assets/sprites/routing.png" width="48" alt="Fable, the house advisor, with a cigar" /> | **Model routing.** A table by task type, applied by code. Override it in `config.json`; every closed room records how it went, and `maitre stats` puts the numbers next to the table. |
| <img src="docs/assets/sprites/doorman.png" width="48" alt="The doorman in sunglasses" /> | **The doorman.** At most 6 rooms work at once. The rest wait on the sidewalk and walk in, first come, first served. A room that waits on its PR gives up its seat and wakes with its conversation intact. |
| <img src="docs/assets/sprites/janitor.png" width="48" alt="The waiter with a tray" /> | **The janitor.** Closes idle rooms with nothing pending and writes their minutes to a markdown vault you can open in Obsidian. Watches PRs too: CI and review notices, and a dance on merge. |
| <img src="docs/assets/sprites/building.png" width="48" alt="The bartender" /> | **The building.** A themed floor per project, a lobby with the reception and the bell, a smoking terrace on the roof, and an elevator between them. |
| <img src="docs/assets/sprites/answer.png" width="48" alt="An agent with a coffee" /> | **Answer from anywhere.** Answer a stuck room from its panel or a desktop notification, only after maître checks its screen still shows the prompt you saw. Read its conversation and write to it from the same panel. Forms with several questions, and the options that widen permissions, stay in the terminal. With the optional plugin, the same answers work for every Claude Code session you start yourself, in the Claude desktop app or a terminal. |

## Quick start

*Right this way.*

You need Linux, Node.js 20 or newer, [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [herdr](https://herdr.dev) and `git`; the pass also needs `gh`. Google Chrome is optional: with it, the lounge opens as an app window.

```sh
git clone https://github.com/danielrdg/maitre
cd maitre
./setup
```

`./setup` builds maître, checks for herdr, Claude Code and `git`, asks where your repos live (suggesting the folders your Claude Code sessions ran in), offers to import those sessions' history, and installs a login service for the lounge, an app icon and, on GNOME, the Super+M quick prompt. It also offers an optional Claude Code plugin that shows the sessions you start yourself in the lounge, and never installs it without your yes (`./setup --plugin` says yes up front). Run it again after a `git pull`.

Just looking? The demo lounge runs on simulated agents and needs neither Claude Code nor herdr:

```sh
npm install && npm run build && npm run demo
```

### Talk to the maître

Run `maitre` and the reception opens in herdr. When you ask for work, it runs `maitre route`, then, unless it has a question for you first, `maitre dispatch`. Here they are as plain commands, with what they print:

```text
you         fix the flaky login test in backend
reception   $ maitre route 41
            route 41 → new room fix-login in backend (change → sonnet)
            $ maitre dispatch 41
            opened fix-login in backend on sonnet

you         it also fails on the redirect after logout
reception   $ maitre route 42
            route 42 → existing room fix-login (change → sonnet)
            $ maitre dispatch 42
            sent to fix-login
```

The reception tells you the outcome in a line of its own. Super+M and a click on the maître in the lounge run the same two steps for you.

The first room in a project stops on Claude Code's question about trusting the repository. maître never answers it for you: answer it once, with the buttons in the room's lounge panel or in its tab, and later rooms of that project start without asking.

`fix-login` walks into the lounge with a coffee, plays cards while it works, and rings the bell if it needs you. When its PR is merged, it dances, then the janitor writes its minutes and closes it. A request on a new topic while six rooms are busy gets `queued: <room> waits for a seat (position 1)`, and it walks in when a seat frees.

Every command, the janitor's rules, what you can answer from the lounge, and setup's flags are in **[the maître guide](docs/guide.md)**.

## How it works

```mermaid
flowchart LR
  you(["You"]) -->|"request"| rec["Reception<br/>Sonnet, routes only"]
  rec -->|"maitre route"| router{{"Router<br/>Haiku + routing.json"}}
  router -->|"known topic"| roomA
  router -->|"new topic"| doorman["Doorman<br/>up to 6 active rooms"]
  doorman -->|"seat free"| roomB
  subgraph herdr["herdr session · maitre"]
    roomA["Room · fix-login<br/>Sonnet, own worktree"]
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

1. **You write a request.** The reception is a Sonnet session whose only tool is Bash, and a guard hook lets through only a short allowlist of `maitre` commands, so it cannot do the work itself. Requests from the lounge and Super+M go straight to the same route and dispatch code.
2. **Haiku picks the table.** `maitre route` shows Haiku the project index, the open rooms and the newest minutes; Haiku names the project, the room and the task type, and code picks the model.
3. **The room opens or hears it.** A known topic goes to its room. A new one gets a worktree on a `maitre/<room>` branch, a herdr tab and `claude` with a short brief, or waits on the sidewalk if six rooms are busy.
4. **Rooms report through Claude Code hooks.** One small hook forwards each event to the daemon and never blocks the agent.
5. **The lounge follows live.** The daemon streams state over SSE; your answers go back to the room through herdr, only after maître reads the room's screen to check it still shows what you answered.
6. **Your own sessions join through a plugin.** Sessions you start in the Claude desktop app or a terminal are not rooms. With the optional plugin, a hook hands their events to the lounge and waits for your answer to a permission or a question; without it, the lounge still lists them from Claude Code's own session list, read-only.

The lounge listens on `127.0.0.1` only, behind a random token. A request that opens a room or a terminal must come from the lounge's own page (its `Origin` and a custom header are checked), so another website cannot send one, and agent text is rendered as text, never as HTML. maître assumes a single-user machine; [who maître trusts](docs/guide.md#one-step-setup-works-today) has the details. The full design is in [docs/design.md](docs/design.md).

## The pass

In a project with `pass.enabled`, the lounge sends every PR a room opens through three steps:

1. **A fresh verifier.** A headless Opus session that has never seen the room checks out the PR's head in its own worktree and proves the change on the running product, following the project's verify skill. It returns PASS, ISSUES or BLOCKED, with evidence files. Code checks the verdict: a PASS for another SHA, or one with no evidence, counts as BLOCKED. ISSUES go back to the room, which fixes them and pushes; the next head is verified again.
2. **A gate written in code.** A PASS for the head SHA, every check green, no open review thread, and no file under the hold paths. The hold paths always include what Claude Code loads from a checkout (`.claude/`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`), so a PR that changes how PRs are judged waits for you.
3. **A squash merge** with `--match-head-commit`, so a push after the gate read fails the merge.

The pass runs in shadow mode by default (`autoMerge: false`): it does everything up to the merge and rings "would merge" instead. `maitre pass verify <pr-url>` checks one PR by hand, `maitre pass status` lists the open jobs, and `maitre pass hold|release <pr-url>` stop and restart one.

maître runs its own PRs through the pass, with the [`verify-maitre`](.claude/skills/verify-maitre) skill. In [#70](https://github.com/danielrdg/maitre/pull/70) the verifier found two real issues, the room fixed them, and the next head got a PASS and merged on its own; [#71](https://github.com/danielrdg/maitre/pull/71) went through on the first round. [#69](https://github.com/danielrdg/maitre/pull/69) changed `src/gate.ts`: it got a PASS and was held for the owner. The acceptance run of the pass found the 2.1.337 regression fixed in [#72](https://github.com/danielrdg/maitre/pull/72).

**Mistakes that come back become checks.** `maitre correct <project>` collects the last 30 days of fix commits, review comments, ISSUES verdicts and reverts, has Opus group the repeated ones into classes, and opens one room per class (three at most, `--dry-run` to only print them). Each room turns its class into a check that fails on a real past instance and passes on today's code. The pass verifies those PRs but never merges them: they change the rules, so you merge them. `maitre stats` ends with the pass record per project: PASS on the first round, ISSUES per PR, held, merged by the pass or by hand, and reverted within 14 days.

The details are in [docs/design.md](docs/design.md#611-the-pass-verify-by-hand-p1).

## The lounge

The lounge is the point. It is pixel art drawn entirely by code, with no sprite sheets and no third-party assets, in the [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen) fonts (SIL Open Font License).

It is a building at night, with three views:

- **The facade.** One lit floor per project, its theme in the windows and its rooms in silhouette. A floor with a room that needs you blinks red. The sidewalk holds the queue and the doorman; the roof holds the smokers.
- **A floor.** One project's rooms: the card table, the slot machines, the bar (coffee for newcomers, whisky for deliveries), the moon gate where Fable, the house advisor, holds court with a cigar, the couch, the dance floor under a mirror ball, and the musician.
- **The lobby and the terrace.** What every floor shares: the queue behind a velvet rope, the reception desk where the maître takes requests and rings the bell for every floor, and the terrace on the roof for rooms waiting on CI, a build or a bot.

Click a floor, or use the **lift** panel, and the elevator takes you there. Rooms ride it too: a room that needs you goes down to the bell, and back up to its table once you answer.

Each project gets a party theme so you know it at a glance: Chinese hall, neon casino, art deco speakeasy, tiki bar, Tokyo karaoke and rooftop garden. The theme sets the walls, the light, one signature piece and the musician's music, and it stays with the project. Change it with the floor's button, or pin it with [`projects.<name>.theme`](docs/guide.md#configuration). The lounge speaks English and Portuguese (`"lang": "pt-BR"` in `config.json`). The rest of the lounge, view by view, is in [the guide](docs/guide.md#the-lounge-view-by-view).

**Model colors** tell you who is working:

<p>
  <img alt="Haiku" src="https://img.shields.io/badge/Haiku-5fd39a?style=flat-square" />
  <img alt="Sonnet" src="https://img.shields.io/badge/Sonnet-5b9cf5?style=flat-square" />
  <img alt="Opus" src="https://img.shields.io/badge/Opus-a77bf0?style=flat-square" />
  <img alt="Fable" src="https://img.shields.io/badge/Fable-f2c03a?style=flat-square" />
</p>

## States

**The place tells the state.** You never read a status line: you look at where the agent is. The sidewalk, the bell and the terrace are shared by every floor; every other place is on the room's own floor. The demo plays every state with simulated agents. Real rooms drive the queue, the coffee, the cards, the slots, the terrace, the bell, the bar, the whisky, the couch, the dance floor and the exit; visits to Fable play only in the demo for now.

<p align="center">
  <img alt="The lounge states, one character each: queued, coffee, cards, slots, smoking, visiting Fable, the house advisor, the bell, ready, whisky, dancing and napping" src="docs/assets/states.png" width="100%" />
</p>

| State | Where | What the agent does | Sound |
|---|---|---|---|
| Queued, waiting for a seat | Sidewalk, outside the lobby | Waits behind the rope for the doorman | |
| New room, planning | Bar | Drinks coffee | |
| Working | Card table | Plays cards | |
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

The bell rings only for a real block: a pending permission, a question with options, or a room that declares itself blocked. Rooms run with Claude Code's `--permission-mode auto` by default, so routine actions go through and only risky ones and questions ring the bell.

## Configuration

maître keeps its state in `MAITRE_HOME` (`~/.maitre` by default), and your settings in `$MAITRE_HOME/config.json`: the folders to index, the doorman's cap, the janitor's timing, the vault, per-project base branch, branch prefix and theme. A bad value falls back to its default with a warning. Setup also writes the `maitre` command, the service, the app icon and the shortcut; [the guide](docs/guide.md#one-step-setup-works-today) lists each one and how to remove it.

The routing table ships in [`config/routing.json`](config/routing.json):

```json
{
  "simple": "haiku",
  "explore": "sonnet",
  "change": "sonnet",
  "build": "opus",
  "decide": "opus"
}
```

To change a task type's model, override it in `config.json`; `maitre stats` prints the table in force and where each model comes from:

```json
{"routing": {"models": {"change": "opus"}}}
```

Every setting, with its default, is in [the guide](docs/guide.md#configuration).

## maître vs firstmate

maître exists because of [firstmate](https://github.com/kunchenguid/firstmate), the agent distro that turns one conversation into a crew of agents, and [shipmate](https://github.com/bpsanti/shipmate), the dashboard that showed how good it feels to *see* that crew. maître borrows their best ideas and makes a different bet: a room per topic, routing by code, and a lounge that is part of the product.

Every firstmate cell below comes from firstmate's (or, for the dashboard, shipmate's) docs, linked at the commit that was checked. maître cells marked *planned* do not exist yet.

| | firstmate | maître |
|---|---|---|
| Who you talk to | One liaison: you talk only to the first mate, which dispatches and supervises the crew ([README][fm-features]) | A reception that sends each topic to its own named room, and any room you can talk to directly (M2a) |
| Cleaning up | Teardown after a task ships or reports, refusing dirty worktrees and unlanded work ([architecture][fm-teardown]) | The same never-lose-work rule, plus a janitor that closes rooms idle for 4 h with nothing pending and writes minutes (M3a) |
| Choosing a model | A static crew harness or dispatch profiles, with an optional typed resolver ([architecture][fm-dispatch]) | A routing table applied by code (M2a), with each closed room's outcome (task type, model, PR merged or not, parks, blocks, time open) recorded and shown by `maitre stats`; tokens, model switches and redo are later. With `routing.learn`, `maitre stats` also suggests table changes for you to apply (M5b3) |
| Always-loaded instructions | `AGENTS.md`, imported by `CLAUDE.md` ([CLAUDE.md][fm-claude]): about 7,350 words at the checked commit | A reception contract capped at 1,500 words, about 730 today (M2a); your own `CLAUDE.md` files still load into it |
| Watching the agents | The session backend's panes; shipmate, a separate project, adds a dashboard refreshed every 30 seconds where you can also answer decisions and queue tasks ([shipmate][sm]) | A built-in lounge updated live over SSE (M1), where you also answer a stuck room and write to it (M5a), and where every Claude Code session you start shows up too, through an optional plugin (M6) |
| Harnesses | Claude Code, Grok, Pi, Codex, OpenCode, Cursor and more ([README][fm-req]) | Claude Code only |
| Session backends | tmux by default, herdr, and experimental ones such as Zellij, cmux and Orca ([README][fm-crew], [backends][fm-backends]) | herdr for maître's rooms; any session for watching and answering (M6) |
| Platforms | macOS and Linux ([README][fm-top]) | Linux; macOS later |
| Maturity | Shipping today, with a large [test suite][fm-tests] | Early: the reception, rooms in worktrees and the lounge (M2a), the setup, login service and quick prompt (M2b), the doorman and the janitor (M3a), parking, PR watching and the router's memory (M3b), the building (M4), answering from the lounge (M5a), the record and `maitre stats` (M5b1), the owner's table and history as context (M5b2), every Claude Code session in the lounge (M6), the pass and `maitre correct` (P1 to P3) |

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

**Will the janitor delete my work?**
No. A room closes only when nothing is pending, and a check that fails counts as pending: the janitor never guesses. Worktrees are removed with `git worktree remove`, never `--force`; branches always stay; a scratch room's files move to the vault. An ignored `.env` file keeps the room open, but other ignored files, such as `node_modules` or build output, go with the worktree, and the minutes list them. Run `maitre janitor --dry-run` to see what it would do first. The full list of what counts as pending is in [the guide](docs/guide.md#the-doorman-and-the-janitor-works-today).

**Does the lounge load anything from the internet?**
No. The server binds to `127.0.0.1` behind a token, and the art and the music are generated by code in your browser.

**Why herdr and not tmux?**
herdr gives each room a real tab you can walk into, plus the commands the lounge needs to read a stuck room's screen and answer it (the [spike](docs/spikes/2026-11-28-m5a-prompts.md) has the details). One session manager for rooms keeps v1 small. A session you start yourself in tmux, a plain terminal or the Claude desktop app is watched and answered through the plugin, whatever runs it.

**Does maître change my Claude Code settings?**
No. maître never writes `~/.claude/settings.json`, `~/.claude.json` or anything else of Claude Code's. The plugin is installed only with your yes, by Claude Code's own `claude plugin install`, and removed with `claude plugin uninstall maitre@maitre`. Setup writes one small file of its own, `~/.config/maitre/runtime.json`, so the plugin can find your Node and the lounge. [The guide](docs/guide.md#every-claude-code-session-the-plugin) has the details.

**Can it answer the Claude desktop app?**
Yes, with the plugin. A permission in Claude Code's ask mode gets **Yes, this time** and **No**, and a question with one answer gets its options, in any mode; the card closes if you answer in the app first. Questions answered through the plugin were tried only in an early spike, not in the end-to-end test. The real test drove a session that reports the desktop app's entrypoint, not the app itself, so a check with the real app is still the last step. What it cannot do on Linux is open the exact conversation in the desktop app, so the panel says to switch to the app. Sessions in herdr and tmux get an **Open in terminal** button.

**Why only Claude Code?**
Rooms are your own Claude Code sessions, so your skills, plugins and global rules keep working inside them. Other harnesses are a non-goal for v1.

**Where does the music come from?**
It is generated live with WebAudio. Each style has a few songs with their own tempo, chords and tune, and the grooves, fills and solos vary as they play. No recordings, so no copyright.

**Why "maître"?**
The maître d' greets you at the door, finds you the right table and keeps the room running. He is also the mascot: grey slicked hair, a moustache and a red bow tie.

## Roadmap

- [x] **M0 · The lounge:** the pixel lounge in demo mode, with music, agent panels and slot machines, in English and Portuguese.
- [x] **M1 · Events:** the Claude Code hook, `maitre room run`, `maitre status`, and real rooms in the lounge over SSE.
- [x] **M2a · Reception and rooms:** the guarded reception, the Haiku router, and rooms in herdr with their own worktrees and models.
- [x] **M2b · The doors:** `./setup`, the login service, the app icon, Super+M, a clickable maître and **Open in terminal**.
- [x] **M3a · Doorman and janitor:** the sidewalk queue and the 6-room cap, the janitor and the couch, and minutes in a markdown vault.
- [x] **M3b · Seats, PRs and memory:** parking after 30 quiet minutes and waking with `claude --resume`, PR watching, and the router reading recent minutes. Checked end to end on a real Claude Code and herdr. A known snag: a status line script that writes a file in the worktree leaves it dirty, so a merged room can stay on the couch.
- [x] **M4 · The building:** a floor per project, six party themes, the lobby and the terrace, and the elevator.
- [x] **M5a · Answer from the lounge:** answers from the panel and from desktop notifications, a conversation tab and a message field, all after checking the room's screen. Checked end to end on a real Claude Code and herdr, including question and permission answers on a live model ([#51](https://github.com/danielrdg/maitre/pull/51)); a change of Claude Code theme was not run.
- [x] **M5b1 · The record:** a fuller outcome line for every close, a 14-day follow-up of the PR, and `maitre stats`, which marks a row under 5 rooms as too few to read. Covered by an isolated end-to-end test; not checked on a real Claude Code and herdr.
- [x] **M5b2 · The owner's table, and history as context:** the `routing.models` override, the table in force in `maitre stats`, and `maitre history import`, which adds your own Claude Code sessions to stats as context. Covered by an isolated end-to-end test, with the flags and `gh` texts it relies on checked against the real tools; the import itself has not run on a real Claude Code.
- [x] **M5b3 · Suggestions:** an optional `routing.learn` makes `maitre stats` suggest a routing-table change from the record (up a model when PRs fail too often, or one down as an experiment when nearly all merge) and print the `routing` section to paste. It only suggests: nothing writes the table, and the router's prompt does not change. The thresholds are provisional until there is real data. Covered by unit and CLI tests; not run on real data.
- [x] **M6 · Every session in the lounge:** an optional Claude Code plugin shows every session you start, in the Claude desktop app or a terminal, as one figure, answers its permissions and questions from the lounge and from notifications, opens its herdr or tmux pane, and types a follow-up into that pane (never into the desktop app, and never while the session is busy or has a draft). Covered by an opt-in end-to-end test on a real Claude Code 2.1.334. Not verified: the typing through the lounge against a real pane, and a question answered through maître's own hook on a real Claude. Not built: an "Open in app" for the desktop app, IDE sessions and macOS.
- [x] **P1 · Verify by hand:** `maitre pass verify <pr-url>` checks out the PR's head in its own worktree, runs a headless Opus verifier with the project's verify skill and a deny list, checks its verdict and evidence in code, and prints it. It merges and comments nothing. Covered by unit and CLI tests with fakes, and run once on a real pull request: PASS in 9 minutes, no permission denied, the product's stack stopped afterwards.
- [x] **P2 · Jobs, the gate and the merge:** the lounge takes each PR a room opens in an enabled project through a fresh verifier and the gate, then squash-merges with `--match-head-commit` when `pass.autoMerge` is on; off, it rings "would merge". `maitre pass status|hold|release`. Run on maître's own PRs: [#70](https://github.com/danielrdg/maitre/pull/70) and [#71](https://github.com/danielrdg/maitre/pull/71) were verified and merged by the pass, and [#69](https://github.com/danielrdg/maitre/pull/69) was held for touching the gate.
- [x] **P3 · Correct and the record:** `maitre correct` opens a room per class of repeated mistakes, to turn it into a check; the pass never merges those PRs. `maitre stats` gains the pass record. Covered by unit tests.

## Credits

- [firstmate](https://github.com/kunchenguid/firstmate), for the agent distro and the crew working in worktrees.
- [shipmate](https://github.com/bpsanti/shipmate), for showing what a live view of the crew can feel like.
- [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen), under the SIL Open Font License.

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

*Bonne soirée.*

## License

MIT. See [LICENSE](LICENSE).
