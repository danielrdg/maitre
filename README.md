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
  <img alt="Platforms: Linux, macOS and Windows" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-5b9cf5?style=flat-square&labelColor=3a130f" />
  <a href="#status"><img alt="Status: early" src="https://img.shields.io/badge/status-early-ff5fa2?style=flat-square&labelColor=3a130f" /></a>
</p>

<p align="center">
  <img alt="The maître lounge as a building at night: the elevator rides from the facade down to a floor, where agents play cards and one dances after a merge, then to the lobby, where a room that needs you waits at the reception bell" src="docs/assets/lounge.gif" width="100%" /><br />
  <sub>The demo lounge: the building, one floor per project, and the lobby with the reception and the bell.</sub>
</p>

> [!NOTE]
> **maître is early.** It works with Claude Code, and its rooms run in [herdr](https://herdr.dev), in tmux or in plain terminal windows. It is developed on Linux. Support for macOS (Apple silicon) and Windows (x86_64) is new and partial, checked in CI and by unit tests, not yet on a real Mac or Windows desktop. See [Status](#status).

## Try the demo

*Right this way.*

The demo lounge runs on simulated agents. It needs `git` and Node.js 20 or newer, and neither herdr nor Claude Code:

```sh
git clone https://github.com/danielrdg/maitre
cd maitre
npm install
npm run build
npm run demo
```

The same commands apply on Linux, macOS and Windows. CI starts the demo on all three without a browser and waits for it to answer over HTTP.

It opens the lounge in a Google Chrome window, or in your default browser, and prints the URL. Use the **demo** menu to block an agent, merge a PR or send in a new room. `Ctrl+C` stops it.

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

## Requirements

- [ ] Linux, macOS (Apple silicon) or Windows (x86_64); see [Status](#status) for what is checked on each
- [ ] [Node.js](https://nodejs.org) 20 or newer
- [ ] [git](https://git-scm.com), and your projects as local clones with an `origin` remote
- [ ] Somewhere for the rooms to run, one of three [backends](docs/guide.md#room-backends-works-today):
  - [herdr](https://herdr.dev), a terminal multiplexer, on Linux and macOS: each room is a tab (tested with 0.8.2)
  - tmux, on Linux and macOS: each room is a window of maître's own tmux server (measured with 3.4)
  - a plain terminal window per room, on Linux, macOS and Windows. maître cannot read it or type into it, so [several things are left to you](docs/guide.md#room-backends-works-today)
- [ ] [Claude Code](https://docs.anthropic.com/en/docs/claude-code), logged in (tested with 2.1.337). On Linux and macOS: `curl -fsSL https://claude.ai/install.sh | bash`
- [ ] [GitHub CLI](https://cli.github.com) (`gh`), for PR watching and [the pass](#the-pass)
- [ ] Optional: [Google Chrome](https://www.google.com/chrome/), so the lounge opens as an app window

With herdr and tmux, maître reads Claude Code's screen, so a new Claude Code version can break it: 2.1.337 changed the input box and broke that reading once, fixed in [#72](https://github.com/danielrdg/maitre/pull/72).

## What setup asks and changes

In the clone:

```sh
./setup --dry-run   # print what setup would do, and install nothing
./setup
```

On Windows, run `setup.cmd` (in PowerShell, `.\setup.cmd`) with the same arguments.

Both first build maître inside the clone when needed. If `claude` or `git` is missing, or no room backend can run, `./setup` says what to install and stops (`--dry-run` only warns; `--yes` goes on without it).

On a terminal it asks the following (`--yes` asks nothing):

1. **Where do your repos live?** Enter takes the suggestion: the roots you already configured, or else whichever of `~/code`, `~/src`, `~/projects`, `~/dev` and `~/git` exist, plus the folders your past Claude Code projects are in. `--dry-run` asks this too, but does not read your sessions, so its suggestion leaves those out.
2. **Open rooms with this backend?** Setup lists the backends this machine can run and offers the first of herdr, tmux and terminal. A yes saves it as `rooms.backend`. It does not ask when `config.json` already names one that can run.
3. **Install the Claude Code plugin?** The default is no. With it, new sessions you start yourself show in the lounge and can be answered there; without it, the lounge only lists the live ones, read-only. `--plugin` and `--no-plugin` answer up front.
4. **Import your past sessions?** Asked at the end, when there are some to import. See [the first five minutes](#the-first-five-minutes).

It then writes the following on Linux. macOS and Windows get another login service, and no app icon or shortcut; [the guide](docs/guide.md#one-step-setup-works-today) lists what differs.

| What | Where |
|---|---|
| Your repo roots, the room backend you said yes to and the project index | `~/.maitre/` |
| The `maitre` command | `~/.maitre/bin/maitre` and `~/.local/bin/maitre` |
| A login service that runs the lounge, enabled and started (`--no-service` skips it) | `~/.config/systemd/user/maitre.service` |
| The app icon and entry | `~/.local/share/icons/`, `~/.local/share/applications/maitre.desktop` |
| On GNOME, **Super+M** for the quick prompt. It takes the key from GNOME's notification list, and skips the step if another shortcut holds it (`--no-shortcut`, `--shortcut <accel>`) | GNOME keyboard settings |
| A pointer the plugin reads, and the list of what setup installed | `~/.config/maitre/runtime.json`, `~/.maitre/installed.json` |

`./setup --uninstall` removes what it installed and gives Super+M back. It keeps your data in `~/.maitre`, and the plugin, if installed (`claude plugin uninstall maitre@maitre`). Run `./setup` again after a `git pull`. The details are in [the guide](docs/guide.md#one-step-setup-works-today).

## The first five minutes

**1. Open maître.** Setup ends by printing what to run next: `maitre`, preceded by a `PATH` line if `~/.local/bin` is not on yours. With herdr or tmux, `maitre` opens a session with the reception and attaches you to it. Detach with `Ctrl+B` then `Q` in herdr, or `Ctrl+B` then `D` in tmux (their defaults); everything keeps running. With terminal windows, the reception runs in the terminal you typed `maitre` in.

**2. Look at the lounge.** Open it with `maitre open` or the maître app icon: the login service runs it with no window. A live lounge has no simulated agents, only your rooms and Claude Code sessions. With none, it says to click the maître at the desk or run `maitre`.

**3. Ask for something.** When you ask for work, the reception runs `maitre route`, then, unless it has a question for you first, `maitre dispatch`. Here they are as plain commands, with what they print:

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

**4. Answer the trust question.** The first room in a project stops on Claude Code's question about trusting the repository. maître never answers it for you: answer it once, in the room's tab or window, or, with herdr and tmux, with the buttons in its lounge panel, and later rooms of that project start without asking.

`fix-login` walks into the lounge with a coffee, plays cards while it works, and rings the bell if it needs you. When its PR is merged, it dances, then the janitor writes its minutes and closes it. A request on a new topic while six rooms are busy gets `queued: <room> waits for a seat (position 1)`, and it walks in when a seat frees.

**Past sessions.** On a terminal, without `--yes` or `--dry-run`, setup counts the Claude Code sessions you ran in the last 90 days. If some can be imported, it shows how many it would classify, at one Haiku call each, and asks `Import them? [y/N]`. The import gives `maitre stats` context. To do it later:

```sh
maitre history import --dry-run   # only count
maitre history import             # count, then ask before importing
```

**When something is off.**

```sh
maitre doctor
```

It prints `ok` or `FAIL` for each check (tools, `PATH`, the service, the project index, the plugin, the lounge), with the fix next to each failure, and exits 1 if any fails. The plugin is optional, but doctor still reports `FAIL` without it.

**Language.** The lounge and the prompt window follow your locale (`LC_ALL`, else `LC_MESSAGES`, else `LANG`): Portuguese for `pt`, English otherwise. To pick one for good, set `"lang": "en"` or `"lang": "pt-BR"` in `~/.maitre/config.json`; `maitre lounge --lang <l>` picks it for one run. The router asks its questions in the language of your request, or in that language setting when it cannot tell; dispatch's messages stay in English.

Every command, the janitor's rules and what you can answer from the lounge are in **[the maître guide](docs/guide.md)**.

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
| <img src="docs/assets/sprites/answer.png" width="48" alt="An agent with a coffee" /> | **Answer from anywhere.** Answer a stuck room from its panel or a desktop notification. In herdr and tmux, maître first checks that the room's screen still shows the prompt you saw, and you can write to the room from the same panel. A terminal-window room is answered through its hook, and you type your messages in its window. Forms with several questions, and the options that widen permissions, stay in the terminal. With the optional plugin, the same answers work for every Claude Code session you start yourself, in the Claude desktop app or a terminal. |

## How it works

```mermaid
flowchart LR
  you(["You"]) -->|"request"| rec["Reception<br/>Sonnet, routes only"]
  rec -->|"maitre route"| router{{"Router<br/>Haiku + routing.json"}}
  router -->|"known topic"| roomA
  router -->|"new topic"| doorman["Doorman<br/>up to 6 active rooms"]
  doorman -->|"seat free"| roomB
  subgraph rooms["Rooms · herdr, tmux or terminal windows"]
    roomA["Room · fix-login<br/>Sonnet, own worktree"]
    roomB["Room · weekly-digest<br/>Haiku"]
  end
  roomA & roomB -->|"Claude Code hooks"| daemon[("Daemon<br/>127.0.0.1 · janitor")]
  daemon -->|"SSE"| lounge["Lounge<br/>pixel art"]
  lounge -->|"request: click the maître or Super+M"| router
  lounge -->|"answer a stuck room"| daemon
  daemon -->|"keys and text, or the hook's reply"| roomA
  classDef now fill:#3a130f,stroke:#ff5fa2,stroke-width:3px,color:#ffe0ef
  class rec,router,doorman,roomA,roomB,daemon,lounge now
```

1. **You write a request.** The reception is a Sonnet session whose only tool is Bash, and a guard hook lets through only a short allowlist of `maitre` commands, so it cannot do the work itself. Requests from the lounge and Super+M go straight to the same route and dispatch code.
2. **Haiku picks the table.** `maitre route` shows Haiku the project index, the open rooms and the newest minutes; Haiku names the project, the room and the task type, and code picks the model.
3. **The room opens or hears it.** A known topic goes to its room. A new one gets a worktree on a `maitre/<room>` branch, a herdr tab, a tmux window or a terminal window, and `claude` with a short brief, or waits on the sidewalk if six rooms are busy.
4. **Rooms report through Claude Code hooks.** One small hook forwards each event to the daemon and never blocks the agent.
5. **The lounge follows live.** The daemon streams state over SSE. In herdr and tmux your answers are typed into the room, only after maître reads its screen to check it still shows what you answered. In a terminal window they go back as the reply of the room's own hook.
6. **Your own sessions join through a plugin.** Sessions you start in the Claude desktop app or a terminal are not rooms. With the optional plugin, a hook hands their events to the lounge and waits for your answer to a permission or a question; without it, the lounge still lists them from Claude Code's own session list, read-only.

The lounge listens on `127.0.0.1` only, behind a random token. A request that opens a room or a terminal must come from the lounge's own page (its `Origin` and a custom header are checked), so another website cannot send one, and agent text is rendered as text, never as HTML. maître assumes a single-user machine; [who maître trusts](docs/guide.md#one-step-setup-works-today) has the details. The full design is in [docs/design.md](docs/design.md).

## The pass

In a project with `pass.enabled`, the lounge sends every PR a room opens through three steps. It also takes your own open PRs on any branch: those the `gh` user opened against the project's base since 2026-12-09, listed with `gh pr list --author @me` on each poll. A PR on the branch of an open room belongs to that room; any other has no room, so ISSUES hold it and ring the bell instead of going back to a room, and a merge rings too. The pass never adopts someone else's PR.

1. **A fresh verifier.** A headless Opus session that has never seen the room checks out the PR's head in its own worktree and proves the change on the running product, following the project's verify skill. It returns PASS, ISSUES or BLOCKED, with evidence files. Code checks the verdict: a PASS for another SHA, or one with no evidence, counts as BLOCKED. ISSUES go back to the room, which fixes them and pushes; the next head is verified again.
2. **A gate written in code.** A PASS for the head SHA, every check green, no open review thread, and no file under the hold paths. The hold paths always include what Claude Code loads from a checkout (`.claude/`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`), so a PR that changes how PRs are judged waits for you.
3. **A squash merge** with `--match-head-commit`, so a push after the gate read fails the merge.

The pass runs in shadow mode by default (`autoMerge: false`): it does everything up to the merge and rings "would merge" instead. `maitre pass verify <pr-url>` checks one PR by hand, `maitre pass status` lists the open jobs, and `maitre pass hold|release <pr-url>` stop and restart one.

maître runs its own PRs through the pass, with the [`verify-maitre`](.claude/skills/verify-maitre) skill. In [#70](https://github.com/danielrdg/maitre/pull/70) the verifier found two real issues, the room fixed them, and the next head got a PASS and merged on its own; [#71](https://github.com/danielrdg/maitre/pull/71) went through on the first round. [#69](https://github.com/danielrdg/maitre/pull/69) changed `src/gate.ts`: it got a PASS and was held for the owner. The acceptance run of the pass found the 2.1.337 regression fixed in [#72](https://github.com/danielrdg/maitre/pull/72).

**Mistakes that come back become checks.** `maitre correct <project>` collects the last 30 days of fix commits, review comments, ISSUES verdicts and reverts, has Opus group the repeated ones into classes, and opens one room per class (three at most, `--dry-run` to only print them). Each room turns its class into a check that fails on a real past instance and passes on today's code. The pass verifies those PRs but never merges them: they change the rules, so you merge them. `maitre stats` ends with the pass record per project: PASS on the first round, ISSUES per PR, held, merged by the pass or by hand, and reverted within 14 days.

To set it up on your own repository, follow [Preparing a repository for the pass](docs/pass-setup.md). The details are in [docs/design.md](docs/design.md#611-the-pass-verify-by-hand-p1).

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

maître keeps its state in `MAITRE_HOME` (`~/.maitre` by default), and your settings in `$MAITRE_HOME/config.json`: the folders to index and the ones to leave out, the doorman's cap, the janitor's timing, the vault, per-project base branch, branch prefix and theme. A bad value falls back to its default with a warning. Setup also writes the `maitre` command, the service, the app icon and the shortcut; [the guide](docs/guide.md#one-step-setup-works-today) lists each one and how to remove it.

To leave a folder out of the index, such as an old second clone of a repository, list it in `exclude` and run `maitre index`:

```json
{"exclude": ["~/old/my-app"]}
```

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

## FAQ

**Will the janitor delete my work?**
No. A room closes only when nothing is pending, and a check that fails counts as pending: the janitor never guesses. Worktrees are removed with `git worktree remove`, never `--force`; branches always stay; a scratch room's files move to the vault. An ignored `.env` file keeps the room open, but other ignored files, such as `node_modules` or build output, go with the worktree, and the minutes list them. Run `maitre janitor --dry-run` to see what it would do first. The full list of what counts as pending is in [the guide](docs/guide.md#the-doorman-and-the-janitor-works-today).

**Does the lounge load anything from the internet?**
No. The server binds to `127.0.0.1` behind a token, and the art and the music are generated by code in your browser.

**herdr, tmux or a plain terminal?**
herdr is picked when it is installed, else tmux, else terminal windows; `rooms.backend` in `config.json` overrides that. herdr and tmux give maître the screen and the keyboard of each room. With terminal windows it has only the room's hooks and process, so it cannot type a follow-up, or close or park a live room to free its seat for the queue. [The guide](docs/guide.md#room-backends-works-today) has the full table. A session you start yourself in tmux, a plain terminal or the Claude desktop app is watched and answered through the plugin, whatever runs it.

**Does maître change my Claude Code settings?**
No. maître never writes `~/.claude/settings.json`, `~/.claude.json` or anything else of Claude Code's. The plugin is installed only with your yes, by Claude Code's own `claude plugin install`, and removed with `claude plugin uninstall maitre@maitre`. Setup writes one small file of its own, `~/.config/maitre/runtime.json`, so the plugin can find your Node and the lounge. [The guide](docs/guide.md#every-claude-code-session-the-plugin) has the details.

**Can it answer the Claude desktop app?**
Yes, with the plugin. A permission in Claude Code's ask mode gets **Yes, this time** and **No**, and a question with one answer gets its options, in any mode; the card closes if you answer in the app first. Questions answered through the plugin were tried only in an early spike, not in the end-to-end test. The real test drove a session that reports the desktop app's entrypoint, not the app itself, so a check with the real app is still the last step. What it cannot do is open the exact conversation in the desktop app, so the panel says to switch to the app. Sessions in herdr and tmux get an **Open in terminal** button. A room cannot be a desktop-app conversation: if you use the app, your rooms still open in a terminal (a terminal window when neither herdr nor tmux is installed).

**Why only Claude Code?**
Rooms are your own Claude Code sessions, so your skills, plugins and global rules keep working inside them. Other harnesses are a non-goal for v1.

**Where does the music come from?**
It is generated live with WebAudio. Each style has a few songs with their own tempo, chords and tune, and the grooves, fills and solos vary as they play. No recordings, so no copyright.

**Why "maître"?**
The maître d' greets you at the door, finds you the right table and keeps the room running. He is also the mascot: grey slicked hair, a moustache and a red bow tie.

## Status

- Early, and Claude Code only.
- **Linux** is where maître is developed and tried on real tools.
- **macOS and Windows:** CI runs the test suite (with some tests skipped) and starts the demo lounge on both. Setup, the login service, `doctor`, the lounge window and notifications are covered by unit tests with the platform injected. None of this has run on a real Mac or Windows desktop: not a room in any backend with a real Claude Code, the login service, a notification or the lounge window.
- **Known gaps on both:** for herdr and tmux rooms and your own sessions, **Open in terminal** looks only for Linux terminals, and parts that read Claude Code sessions and processes still read `/proc`.
- **Known gap on macOS:** notifications have no buttons.
- **Known gaps on Windows:** tmux does not run there, the plugin does nothing, a terminal-window room's prompts can only be answered in its window, the command maître types into a herdr pane is written for `sh`, a command line is capped at 32 KiB (below the brief limit), and there are no desktop notifications.
- Working today: the reception, rooms in git worktrees, the lounge, answering from it, the janitor, and the pass.
- [The roadmap](docs/roadmap.md) says what was checked on real tools and what was not; [maître vs firstmate](docs/firstmate.md) compares it with a mature alternative.

## Credits

- [firstmate](https://github.com/kunchenguid/firstmate), for the agent distro and the crew working in worktrees.
- [shipmate](https://github.com/bpsanti/shipmate), for showing what a live view of the crew can feel like.
- [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen), under the SIL Open Font License.

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

*Bonne soirée.*

## License

MIT. See [LICENSE](LICENSE).
