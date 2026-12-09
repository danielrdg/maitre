# The maître guide

Everything the [README](../README.md) leaves out: how to install and run maître, what each part does, and every setting.

To have the PRs your rooms open verified and merged, follow [Preparing a repository for the pass](pass-setup.md).

## Requirements

- **Node.js 20 or newer.**
- **Linux, macOS (Apple silicon) or Windows (x86_64).** maître is developed and tested on Linux. The macOS and Windows support is new: setup, the login service and `doctor` have unit tests for both, but have not run on a real Mac or Windows machine.
- **Google Chrome** (optional): the lounge and the quick prompt open as app windows, with maître's own Chrome profile. Chromium is not used: on Ubuntu it is a snap, which cannot use a profile in maître's hidden folder. Without Google Chrome, the lounge opens as a tab in your default browser and the prompt is a normal tab, not a small window.
- **For real rooms:** [Claude Code](https://docs.anthropic.com/en/docs/claude-code), with `claude` on your `PATH`.
- **For the reception and rooms:** one [room backend](#room-backends-works-today) ([herdr](https://herdr.dev), tmux or a terminal window), Claude Code (tested with 2.1), and `git`. Your projects are local clones with an `origin` remote.
- **For the plugin (optional):** Claude Code 2.1.333 or newer (tested with 2.1.334). It shows and answers sessions you start yourself, in the Claude desktop app or in a terminal. "Open" for a session in tmux needs tmux (tested with 3.4). See [Every Claude Code session](#every-claude-code-session-the-plugin).
- **Claude Code auth:** whatever already works for `claude` works in maître. API keys, gateways (`ANTHROPIC_BASE_URL`), Bedrock, Vertex, Foundry and `CLAUDE_CONFIG_DIR` pass through to the room backend, the reception and the rooms; only the session markers of a Claude Code you launch `maitre` from are dropped. The login service is different: see [The service](#one-step-setup-works-today).

## Run the demo lounge (works today)

```sh
git clone https://github.com/danielrdg/maitre
cd maitre
npm install
npm run build
npm run demo          # same as: node bin/maitre lounge --demo
```

maître starts a small server on `127.0.0.1`, prints the lounge URL with its access token, and opens the window. Press `Ctrl+C` to stop.

```text
maitre                                   open the reception and the lounge in the room backend
maitre open                              open the lounge window, starting the lounge if needed
maitre prompt                            open the small prompt window, starting the lounge if needed
maitre serve [--port <n>]                run the live lounge with no window (what the login service runs)
maitre setup [--dry-run] [--uninstall]   install the command, the service, the icon and the shortcut
maitre index [--root <dir>]...           scan your repos for the project index
maitre projects                          list the indexed projects
maitre doctor                            check what is missing and how to fix it
maitre room list                         rooms, their backend status and lounge state, queued and failed rooms
maitre room send <room> "<text>"         send a room a message without waiting for its turn
maitre room close <room>                 write a room's minutes, exit it and close its tab (its folder is kept)
maitre room wake <room>                  bring back a parked room (or one whose Claude died) with its session
maitre room wake --all-dead              bring back every room that died without being closed
maitre janitor [--dry-run]               run the janitor once now (--dry-run: only print what it would do)
maitre stats [--days <n>]                the table in force, and how closed rooms turned out, per task type and model (default 90 days)
maitre history import [--days <n>] [--dry-run] [--yes]   add your own Claude Code sessions to stats as context (one Haiku call per new session)
maitre pass verify <pr-url>              verify one PR on the running product with a headless Opus verifier (merges nothing)
maitre room open <name> [--project <p>] --model <m> --task <type> (--brief "<text>" | --brief-file <path>)
maitre route <id> [<id>...] [--json]     what the reception runs: classify a request
maitre dispatch <id>                     what the reception runs: open or feed the room
maitre lounge [--demo] [--port <n>] [--no-open] [--lang en|pt-BR]
maitre room run <name> [--brief-file <path>] [-- <claude args>]
maitre status <working|waiting|blocked> "<text>" [--option <o>]...
maitre status holding "<reason>" --until <HH:MM|date-time> | --for <N>m|h|d

  --demo        Run the lounge with simulated agents
  --port <n>    Preferred port (default 8737; falls back to the next free one)
  --no-open     Do not open a browser window
  --lang <l>    Interface language: en or pt-BR (default: config lang, else your locale)
```

Want `maitre` on your `PATH`? Run `npm link` once from the clone.

`npm install` reports dev-only advisories in `extract-zip`, which `puppeteer-core` uses only to download a browser; the asset script uses your system Chrome instead, so that path never runs. Do not run `npm audit fix --force`: it downgrades `puppeteer-core` and breaks `npm run assets`.

The demo is a building of four made-up projects (`webshop`, `api`, `mobile` and `docs`) and a scratch room, so it opens on the facade. The **demo** menu in the corner lets you block an agent (it takes the lift down to the bell in the lobby), merge a PR (the room dances on its floor) and send a new room to the queue on the sidewalk, from any view. Click any agent for its panel, pull a slot lever, click the musician for music, and change a floor's theme with its button (in the demo the change stays on the page). Sound starts after your first click, as browsers require.

## Your first reception (works today)

Put `maitre` on your `PATH` (`npm link`, above), tell it where your repos live, and open it:

```sh
maitre index --root ~/code     # finds git repos up to two levels down; run it again after adding repos
maitre projects                # what it found: name, base branch, path
maitre                         # opens the reception and the lounge
```

Outside the section on backends, this guide describes rooms in herdr, the default when it is installed; [Room backends](#room-backends-works-today) says what tmux and terminal windows do differently.

With herdr, `maitre` starts a herdr session named `maitre` with two tabs, **reception** and **lounge**, opens the lounge window and attaches you to herdr, on the reception. Detach with herdr's detach key (`Ctrl+B` then `Q` by default): everything keeps running. Run `maitre` again to come back; it reuses the tabs that are alive and creates only what is missing. Run inside a herdr pane (`HERDR_ENV` set), `maitre` sets the tabs up and does not attach; it prints the command to run from outside herdr. The lounge window opens only when the lounge itself (re)starts; after closing it, `maitre open` brings it back. When the login service from [`./setup`](#one-step-setup-works-today) is running, `maitre` uses its lounge and does not create a **lounge** tab.

**The first launch.** Claude Code asks whether you trust a folder the first time it starts there. maître answers that dialog on screen only for its own folders: the reception's folder (`$MAITRE_HOME/reception`) and the scratch folders. It never answers for a room worktree, because Claude Code records a worktree's trust under the project's main clone (as of Claude Code 2.1), and that choice is yours. When a new worktree room shows the dialog, the room still opens, `maitre dispatch` and `maitre room open` say "answer the folder-trust question in the lounge or its tab", and the lounge rings until you answer it. The room's panel shows the folder and two buttons, **Trust this folder** and **No**, and its desktop notification offers the same two. **No** makes Claude exit, so the panel asks you to press it again. maître sends the keys only after it reads the dialog on the room's screen; if the room moved on, it sends nothing and says "the room moved on; look again". You can still answer in the tab. Once you trust a project, its later rooms start without asking. maître never edits Claude Code's config files itself.

**What the reception does.** You type a request (*fix the login redirect in backend*). A hook saves your words to a file and gives the request a number. The reception then runs `maitre route <id>`, a short Haiku call that sees the project index and the open rooms and picks the project, the room and the kind of task. Then `maitre dispatch <id>` opens a new room or sends the request to the room that already handles the topic. If the request is unclear, the reception asks you one question first. It also answers "what's going on?" (`maitre room list`), "which projects do you know?" and "close fix-login".

**What it does not do.** The reception never does the work: it does not read code, edit files or answer technical questions. Its only tool is Bash, and a guard hook lets through only a short allowlist of `maitre` commands that take numbers and room names, nothing else; your words never become part of a command line. It runs with Claude Code's setting sources off, so your settings, hooks and plugins do not load into it. Claude Code still loads your user and organization `CLAUDE.md` (and any claude.ai connectors you have) into it, which costs some tokens, but the guard denies every other command and tool, so they cannot widen what it can run.

**Which model.** The reception runs on Sonnet. To try it cheaper, start it with `MAITRE_RECEPTION_MODEL=haiku maitre` (it applies when the reception tab is created). Rooms get their model from the kind of task, through [`config/routing.json`](../config/routing.json):

| Task type | Model | For |
|---|---|---|
| `simple` | Haiku | A quick lookup or a trivial answer |
| `explore` | Sonnet | Reading and research, no changes |
| `change` | Sonnet | A small or medium code change |
| `build` | Opus | A new feature or a large piece of work |
| `decide` | Opus | A design or architecture decision |

Haiku names the task type and code picks the model, and an unknown type gets Sonnet.

To pick a different model for a task type, put it in `$MAITRE_HOME/config.json`:

```json
{"routing": {"models": {"change": "opus"}}}
```

The override is read entry by entry, on top of `config/routing.json`: a type you leave out keeps the shipped model. An unknown task type or model is ignored with a warning, and a `routing` or `models` of the wrong shape, or a `config.json` that cannot be read, gives one warning and the shipped table. A missing section is silent. A request already queued keeps the model it was routed with. Nothing writes either file, and `maitre stats` prints the table in force with where each model comes from. Inside a room, Claude can hand reading to a `reader` subagent on Haiku and research to an `explorer` on Sonnet.

To have `maitre stats` suggest changes to the table, turn on `routing.learn` (off by default):

```json
{"routing": {"learn": true}}
```

`maitre stats` then adds a `Suggestions` section with one line per task type, either a suggestion or the reason there is none. It counts only routed rooms closed in the last 90 days (whatever `--days` says), on the model the table now gives that type; hand-opened rooms and your own sessions never count. A type goes up a model when at least 8 of its PRs were settled and under 60% merged. It goes one model down, as an experiment, when at least 15 were settled, 90% or more merged, none of the newest 10 closed unmerged and fewer than 25% of its code rooms ended without a PR; it is not suggested when the cheaper model's pooled record or any unbroken stretch of rooms on it in that window would send it back up. A room dated in the future (a clock set wrong) still counts. The thresholds are provisional until there is real data. When there is a suggestion, `maitre stats` also prints the `routing` key with every suggestion applied, ready to paste over the one in `$MAITRE_HOME/config.json` (the real output shows your own path):

```
  To apply, replace the "routing" key in $MAITRE_HOME/config.json with:
  "routing": {
    "learn": true,
    "models": {
      "change": "opus"
    }
  }
```

You apply it by hand: nothing writes `config.json` or `config/routing.json`, and the router never sees any of it. A `learn` that is not `true` or `false` is off, with a warning in `maitre stats` only.

**Where the work happens.** A room for a project gets a git worktree at `$MAITRE_HOME/worktrees/<project>/<room>`, on a new branch `maitre/<room>` cut from `origin/<base>` after a `git fetch`, from your local clone (nothing is cloned). A request without a project gets a scratch folder at `$MAITRE_HOME/scratch/<room>`. Each room is a herdr tab (or a tmux window, or a terminal window) named `<project> / <room>` running your own Claude Code with `--permission-mode auto`, so your skills and global rules work there. Walk into the tab to talk to it. Follow-ups typed at the reception go to the room that has the topic; a room that is waiting on you (a permission or a question) is not interrupted, and the reception tells you to answer it in its tab (or [from the lounge](#answering-from-the-lounge-works-today)). From any terminal, `maitre room send <room> "<text>"` does the same.

**Closing a room.** Tell the reception "close fix-login", or run `maitre room close fix-login`: it writes the room's minutes (it prints "writing the minutes…"; the Haiku call takes up to a minute), then an idle room gets `/exit`, then the tab closes. A room that is still working is closed mid-turn: the tab closes and that turn is cut off, so wait for it to finish if you want its result. A room closed by hand keeps its worktree, its branch and its scratch folder, and opening a room with the same name later reuses them; for a worktree or a branch it says so (`reopened existing worktree on <branch>`, or `reopened existing branch <branch>`), for a scratch folder it says nothing; remove a worktree by hand from your clone when you are done with it (`git worktree remove <path>`). On a queued room, `maitre room close` takes it off the sidewalk (or out of the failed list) instead. If a room's Claude dies or herdr restarts, `maitre room list` shows the room as `not running` (and as `parked — wake: maitre room wake <room>` when its session is known), and the next `maitre` closes its leftover tab. Rooms left idle are closed for you by [the janitor](#the-doorman-and-the-janitor-works-today).

## Room backends (works today)

A room runs in one of three backends. The room itself is the same in all of them: your `claude` in the room's folder, with maître's hooks, so the lounge, the router, the minutes, PR watching and the pass work from the same files.

| Backend | Runs on | A room is | maître can |
|---|---|---|---|
| `herdr` | Linux, macOS | a herdr tab (tested with 0.8.2) | read its screen, type into it, close it |
| `tmux` | Linux, macOS | a window of maître's own server, `tmux -L maitre` (measured with 3.4) | read its screen, type into it, close it |
| `terminal` | Linux, macOS, Windows | a new window of your terminal | only follow it through its hooks and its process, and stop its Claude when you close the room |

tmux and terminal rooms have run only on Linux, and no room has run on macOS or Windows. [The design](design.md#615-room-backends) says what was measured.

### Pick and change the backend

Set `rooms.backend` in `$MAITRE_HOME/config.json`:

```json
{"rooms": {"backend": "tmux"}}
```

Without it, maître takes herdr when it is on `PATH`, else tmux when it is on `PATH` (not on Windows), else `terminal`. An unknown value is ignored with a warning.

`./setup` lists the backends this machine can run. When `config.json` names none that can run, it offers the default and saves it after a yes (`--yes` saves it without asking). To change a saved choice, edit `config.json`. `maitre doctor` checks the backend in use: herdr or tmux and its version, or a terminal program on `PATH`. For `terminal` it also lists what you give up. It does not check that there is a display to open the window on.

A change applies to rooms opened from then on, queued ones included, and to a closed room you open again. A running or parked room stays where its record says, also when it is woken.

The terminal program is `x-terminal-emulator`, else `gnome-terminal`, on Linux; Terminal.app (through `osascript`) on macOS; `wt.exe`, else `conhost.exe`, on Windows. On Linux a room does not open when maître finds no display.

### What each backend does

| | herdr | tmux | terminal |
|---|---|---|---|
| A follow-up to a running room (reception, message field, `pr.autoWake`, the pass) | typed and confirmed | typed and confirmed | not typed: `needs you: type it in its window` |
| A follow-up to a parked or dead room | wake, then type | wake, then type | wake, with your request as the resume's prompt |
| Answering a permission or a question from the lounge | screen checked, then keys | same | through the room's hook |
| The room's own `maitre status blocked` question | answered from the lounge | same | `answer it in its window` |
| The folder-trust dialog | maître's own folders answered for you, the rest from the lounge or the tab | same | always yours, in the window |
| The janitor's idle close and the couch | yes | yes | only after you exit the room's Claude |
| Parking after 30 quiet minutes | yes | yes | no |
| **Open in terminal** | focuses the tab and opens a terminal | selects the window and opens a terminal on the session | macOS brings the window forward; elsewhere the panel names its title |
| `maitre` | reception and lounge tabs | `reception` and `lounge` windows | the lounge in the background, the reception in your terminal |

When the login service is running, `maitre` uses its lounge and opens no lounge tab or window.

### tmux

- maître's server is separate from yours, on the socket `maitre` (`MAITRE_TMUX_SOCKET` names another). maître refuses a socket that belongs to another user. `tmux -L maitre attach -t maitre` walks in; run inside tmux, `maitre` prints that command and does not attach.
- A window stays open after its command ends, so you can read what it said.
- The room's state comes from its hooks, where herdr detects it. An interrupted turn fires no `Stop` hook, so such a room would read as working until your next prompt (inferred, not measured).
- A tab character in a follow-up is typed as four spaces, and a text with control or invisible characters is refused.
- On Linux maître also checks Claude Code's session list to tell that the Claude is still there. On macOS only the pane and the room's exit line tell.

### Terminal windows

maître cannot see what is on the screen or typed in the input box, so it never does anything that could lose a draft on its own:

- **Follow-ups** to a running room are not typed. The reception and `maitre dispatch` answer `needs you: type it in its window` and that the request was not sent; the message field shows your text with a **Copy text** button. With `pr.autoWake` you also get a desktop notification. The pass retries and holds the job after `pass.tellMinutes`.
- **Waking** with a request passes it to `claude --resume`. A request with hidden characters, or longer than a brief may be, is not passed: the room wakes, and you type it in its window. A wake is judged by the hooks alone, so a session picker or "session not found" on screen is not seen. A room with no `SessionStart` after a minute is left as still starting.
- **Answers from the lounge** go through the room's hook: **Yes, this time** and **No** for a permission, and the options of a single question, with the same limits as [your own sessions](#every-claude-code-session-the-plugin). There is no typed answer and no reason field. The lounge has to be running, and the hook waits up to 590 seconds before the room shows its own dialog. If you moved the selection in the window without submitting, an answer from the lounge is still taken. A desktop notification offers only the options of a question, not a permission; for the room's own `maitre status blocked` question its buttons are refused with `answer it in its window`.
- **On Windows** the hook does not answer: every prompt is answered in the window.
- **Folder trust** is yours in every folder, the reception's and the scratch ones too, with no buttons. After 30 seconds without a `SessionStart`, the room shows `may be waiting on the folder-trust dialog; answer it in its window`.
- **No automatic close, couch or park.** A live room is skipped by the janitor (`its backend cannot check the input box`), a merged or closed PR included. Once you exit its Claude, the janitor treats it like any room whose Claude is gone. It goes by the exit line `maitre room run` writes: a room that ended without one (a reboot, say) is left for you to wake or close.
- **The queue.** A live room keeps its seat unless it has an open PR. When the house is full of terminal rooms, queued rooms show `waits for you to end a room`.
- **Closing by hand.** `maitre room close` warns that the input box could not be checked (anything typed and not sent is lost) and stops the room's Claude, a turn in progress included. It never closes the window; whether the window stays is your terminal's setting. If Claude is still there after 5 seconds, it says to exit it in its window. On Windows it uses `taskkill` without `/F`, which has never been run and may not stop a console program.
- **Finding the window.** Its title is `<project> / <room>`. Only macOS can bring it forward.

## The doorman and the janitor (works today)

Both run inside the lounge process: the login service (`maitre serve`) or `maitre lounge` in a terminal. Without a running lounge, queued rooms wait and nothing is closed for you.

**The doorman.** At most `capacity` rooms (default 6) are active at once. A room is active while its Claude runs, it is not on the couch, it has not given up its seat and it has no open PR. A new room asked for past that cap waits on the sidewalk: the reception, the prompt and `maitre dispatch` answer "queued: <room> waits for a seat (position N)", and the lounge shows it behind the velvet rope. When a seat frees (a room closes, goes to the couch, opens a PR, gives up its seat or exits), the doorman opens the oldest queued room, first in, first out. A follow-up for a room that already runs is never queued, and a follow-up for a queued room joins its queue entry, so the room's brief carries both when it opens. A queued room whose open fails is tried again a minute later at the earliest, however often seats change; after three failed opens in a row it leaves the queue for a failed list, with the error, and the lounge tells you (a line in its log and a desktop notification). `maitre room list` shows queued rooms with their position and failed ones with the error and their request ids, and `maitre room close <room>` removes either. The cap is soft: a couched room, a room with a PR or a parked room that gets a new prompt comes back even if that puts the count over the cap, and new rooms wait until it drops. A room you open yourself with `maitre room open` skips the doorman but counts as active. Rooms started with `maitre room run` are not registered rooms: neither the doorman nor the janitor touches them.

**The janitor.** Every 5 minutes, and once when the lounge starts, the janitor looks at every room whose last activity is older than the idle time (4 hours by default) and whose state is idle (ready at the bar, or on a coffee: its Claude started and no turn followed). A room whose Claude is gone (a crash, a reboot) also waits the idle time; that keeps it around for you to walk back in. For each such room it checks what is pending, then:

- **nothing pending:** it writes the room's minutes, closes the tab (with `/exit` first, typed only into an empty input box), removes a code room's worktree with `git worktree remove` (never `--force`) and keeps its branch, and moves a scratch room's files to the vault;
- **something pending:** the room goes to **the couch**, with the reasons. It keeps running, it does not count toward the cap, and the lounge shows it napping on the couch; click it for the reasons. `maitre room list` shows it as `couch: <reasons>`. The janitor checks it again on every tick and closes it once nothing is pending. A new prompt brings it back to work. A room whose Claude is gone is not on the couch, but `maitre room list` shows what keeps it (`pending: <reasons>`), and a room closed with minutes shows as `closed`.

**What counts as pending** (the never-lose-work rule). The janitor never closes a code room when any of these is true:

- a change is not committed: anything in `git status`, untracked files included;
- an ignored `.env` or `.env.*` file is there (other ignored files, such as `node_modules` or build output, go away with the worktree, and the minutes list them);
- a commit is not pushed: compared with the branch's upstream, else `origin/<branch>`, else `origin/<base>`. A commit that reached the base through a merged PR (squash merges too) counts as landed, also when the room pushed its branch under another name (`git push origin HEAD:refactor/x`): that PR is found by the room's newest commit;
- a PR for the branch is open;
- the room is waiting on you (a permission, a question, or `maitre status blocked`);
- the worktree is not on its branch (a detached HEAD or another branch checked out);
- a rebase, merge, cherry-pick, revert or bisect is in progress;
- some commits exist only in this worktree's history (made on a detached HEAD and left behind);
- there is text in the room's input box that you never sent (`/exit` would be typed after it and sent along), or maître cannot find the input box on the tab's screen.

A scratch room is pending only while it waits on you or holds unsent text. Uncommitted changes are listed by name, up to three. Any check that fails (git, `gh`, the room backend) counts as pending, with the error as the reason: the janitor never guesses. PR checks run only when `origin` is on GitHub, with your `gh` login. Right before closing the tab it reads the room's activity again, and a room with any new event, or one herdr shows working or waiting on you, is left alone (`room became active`; Claude Code's idle notification is not activity); right before removing the worktree it runs the local checks again, and if one finds something, the room is still closed but its worktree stays, with the reason in the minutes and the log.

### Holds

A room that declared `maitre status holding "<item>" --until <time>` stays open for that item:

- **The janitor** never closes it while the hold lasts, for idleness or after its PR merged or closed, and for an hour past its end; it may still park a quiet room with an open PR. Its log says `on hold until <time>: <item>`, then `hold due since <time>: <item>`.
- **When the time comes**, the lounge tells the room once, waking it first if its Claude is gone: `maître hold due (<time>): <item>. Do it now, then run maitre status working "<what>" or finish your work.` This does not depend on `pr.autoWake`. A room with a draft in its input, or one that needs you, is not told; the lounge log says why, and the next tick tries again.
- **In the lounge**, a held room at rest is drawn on the couch, labelled "On hold: a named item is still due", and its panel says `On hold until 18:00: <item>`, then `Due since 18:00: <item>`. It never rings: you are not being asked for anything. A held room that works or needs you shows that instead.
- **It ends** when the room declares any other `maitre status` (`working` once it takes the item up), or an hour after its time. From then on the usual rules apply: a room that finishes with nothing pending, a merged PR included, closes by itself.

A held room keeps its seat and its Claude while it holds (unless it is parked for an open PR), so it counts toward `capacity`. `maitre room close` still closes a held room by hand.

**Minutes and the vault.** Each closed room leaves a markdown file in the vault, `$MAITRE_HOME/memory` by default (`~/.maitre/memory`): `minutes/YYYY-MM-DD-<room>.md` (a second one on the same day gets `-2`, then `-3`). Haiku writes it from the room's transcript: what was asked, what was done, links (PR, commits) and loose ends. Its front matter has `room`, `project`, `branch`, `model`, `opened`, `closed` and `closedBy` (`janitor` or `user`), and its `[[<project>]]` and `[[<room>]]` links make the vault work as an Obsidian graph. When the Haiku call fails, the minutes are built from what maître knows (the task, the last steps, the last reply, the branch and its commits) and say "no summary". A scratch room's files move to `rooms/<room>/` in the vault, never deleted (a name clash gets a suffix), and the empty scratch folder is removed. Rooms opened before M3a have no transcript path, so their minutes use the fallback.

**Old event logs.** Each janitor pass also deletes `$MAITRE_HOME/state/rooms/<room>/events.jsonl` of a room closed for good more than 30 days ago. The room's record and brief stay. Open rooms keep their whole log, and a dry run deletes nothing.

**See before it acts.** `maitre janitor --dry-run` prints what the janitor would decide right now for every room (`close`, `couch`, `park`, `skip` or `error`, with the reasons) and acts on none of it: no room is closed, couched or parked, and no record, log or minutes are written. It still does what its checks need: with herdr, it starts maître's herdr server if it is not running, and it may `git fetch` a merged PR's head into a room's clone to tell whether its commits landed. It works without a lounge. `maitre janitor` alone runs one pass for real. Every decision the janitor takes for real (not a dry run) goes to `$MAITRE_HOME/state/janitor.log`, one JSON line per decision (`ts`, `room`, `decision`, `reasons`), readable only by you; a `skip` is written only when it changes, and the file rolls over to `janitor.log.1` past 1 MB. The service's log (`journalctl --user -u maitre`) gets a line when the janitor closes, couches or parks a room and when the doorman opens one from the queue.

**Upgrading from before M3a.** Rooms you closed by hand before M3a carry only a "not running" mark, without minutes, so the janitor takes them for rooms whose Claude died. Once one is idle long enough and nothing is pending, the janitor closes it for good: fallback minutes, and a code room's worktree removed with `git worktree remove` (its branch stays; ignored files other than `.env` and `.env.*`, such as `node_modules` or build output, go with it). Before you restart the service on the new version, run `maitre janitor --dry-run` and look at what it would close. Those rooms are never offered for waking either: maître marks every room it opens (and every room it finds running) as one it may wake, and a room closed by hand before M3a has no such mark, so it shows no Wake button, is not offered to the router and is not woken by `pr.autoWake`. `maitre room wake <room>` still wakes it if you ask by name. The same goes for a room whose Claude died before the upgrade (a reboot to install it, say) and that no janitor tick has seen running since: maître cannot tell it from one you closed by hand, so `maitre room list` and `maitre room send` show it as not running and add `if its Claude crashed, wake it with: maitre room wake <room>`. Opening it again starts a fresh Claude; waking it resumes its conversation.

## Seats, PRs and memory

These run in the lounge process too, next to the doorman and the janitor.

**Memory.** The doorman also holds new rooms while memory is short (`seat.minFreeGb`, `seat.maxPressure` below): they queue, and `maitre room list` and the lounge say why. `maitre room open` and a wake by name skip this check. On Linux with a systemd user session, maître starts the herdr or tmux server and each room in their own systemd scope, so a kill of the lounge's service leaves them running and `systemd-oomd` can take one room instead of all of them. A herdr server that was already running stays where it was until it is restarted.

**After many rooms died.** `maitre room wake --all-dead` wakes, one at a time, every room whose Claude was killed or failed without the room being closed or parked, and tells each it was interrupted. It stops when memory runs short and names the rooms left; run it again later.

**Giving up the seat.** A room on the couch, or one with an open PR, that has been quiet for `seat.releaseMinutes` (30 by default) is **parked**: the janitor records its Claude Code session id, types `/exit` (only into an empty input box; text you left there makes it wait for the next tick) and closes its tab. Its worktree, branch, session and PR state stay. A parked room naps on the couch, dimmed, does not count toward the cap, and shows in `maitre room list` as `parked — wake: maitre room wake <room>`. A plain idle room is not parked: it keeps its Claude until the 4 h rule. A parked room with nothing pending is still closed by the janitor after the idle time.

**Waking a room.** A follow-up routed to a parked room wakes it and then delivers the request. So do `maitre room wake <room>` and the **Wake** button in the room's panel. A wake opens a new tab or window, in the room's backend, in the room's folder and runs the same `claude` command as before with `--resume <session>`, so the conversation goes on where it stopped. A room whose Claude died (a crash, a reboot) and whose session is known can be woken the same way. A slow resume is waited for (up to a minute, even when `claude` takes a while to show up in the tab); if its session still has not started by then, the tab is kept and the reply says to check it. Until the backend shows its Claude (at most 10 minutes), the room shows as `starting — check its tab`, and maître neither wakes it again nor closes that tab; if nothing is happening there, close the tab and wake the room again. If the session cannot be resumed (not found, Claude exits, the session picker opens), maître starts a fresh Claude with the room's notes (task, last steps, last reply, links, fenced as data) and your request in its brief, and says so. If the resumed Claude stops on a question (the folder-trust dialog in a worktree, for example), the room is back but needs you (the lounge rings for it), and the request is not sent: answer in its tab (or, for the folder-trust dialog, with the buttons in its panel) and send it again. If its Claude goes away before you answer, the room is parked again and the janitor treats it like any room whose Claude died. If a request sits typed in a room's input without being sent (a Claude still finishing its start), maître watches the box for a while and presses Enter once, only over the text it typed. A request that is still not confirmed is never reported as sent: the reply says it may be typed in the room's input and to check its tab, and `maitre room send` exits 3. A wake never waits in the queue. `maitre room send` does not wake a parked room: it says to run `maitre room wake <room>` first. `maitre room open` refuses a parked room, since a fresh Claude would drop its session and its PR state: wake it, or close it first with `maitre room close`. A room whose Claude died without parking can still be opened fresh.

**Watching PRs.** Every `pr.pollMinutes` (2 by default) the lounge looks at each code room's PR with your `gh` login, when `origin` is on GitHub. It finds the PR from a PR link the room printed, from the room's branch, or, when the room pushed its branch under another name (`git push origin HEAD:refactor/x`), from the room's newest commit. A PR whose head has another name is the room's only when its head commit is one the room made (past `origin/<base>` on the room's branch). Then:

- **a check fails** or **a review or comment arrives** (from anyone but the PR's author): the room gets a **notice**, an orange balloon in the lounge, with no bell and no sound. Click the room for the notice and a link to the PR. `maitre room list` shows it after the room's state (`; PR ci: CI failed: build`). A review that lands in the same poll as a failing check rides on the CI notice (`CI failed: build; new review from <login>`). The notice goes away when you next prompt the room, and a merge or a close replaces it with a notice of its own. maître does not prompt the room itself, unless you set `pr.autoWake` to `true`: then the room is woken if needed and gets one line, `maître PR notice (ci): <PR URL>` or `maître PR notice (review from <login>): <PR URL>`, never the text of a comment. A room with text in its input box, or one being closed, is not told, and neither is a room whose PR was merged or closed in the same poll;
- **the PR is merged:** the room dances on the floor for `pr.danceMinutes` (3 by default), then the janitor closes it with minutes that say why, without the 4 h wait, whether its Claude is resting at the prompt (a `maitre status waiting` it never took back included) or already gone. A merged branch counts as landed. If something else is pending, a running room goes to the couch instead, and a parked one stays parked, its reasons shown as `pending:` in `maitre room list`. The dance shows only while the room is at rest: a room that works or needs you keeps its place (and its bell);
- **the PR is closed without merge:** the room closes with minutes the same way, and its branch stays. Local work left behind sends a running room to the couch; a parked one stays parked.

**The router's memory.** The router sees the 10 newest minutes in the vault (room, project, date and the first line of what was asked). When a new request picks up the topic of a closed room of the same project, the new room's brief ends with that room's newest minutes (up to 6 KB), under `# Minutes of <room> (closed <date>)`.

## Answering from the lounge (works today)

This section is about rooms in herdr and tmux; for terminal-window rooms see [Terminal windows](#terminal-windows). For sessions you start yourself, in the Claude desktop app or in a terminal, see [Every Claude Code session](#every-claude-code-session-the-plugin).

A room that needs you still rings the bell. Click it (or the red **needs you** chip) and its panel lets you answer there, without a terminal. The panel shows what the room asks, always as plain text: the question and its options, or the full command, edit or file a permission is for.

**What you can answer from the lounge:**

- **A question with one answer.** This is Claude Code's `AskUserQuestion` with a single question that takes one option. Click an option, or **Type something** and send your own answer, on one line.
- **A permission for a shell command, a file edit or a new file** (Bash, Edit and Write). You get **Yes, this time** and **No**, nothing else: the options that widen what the room may do stay in the terminal. After a **No**, Claude Code stops that turn and the room goes back to the bar, ready for your next message.
- **The room's own question**, the one it asks with `maitre status blocked "<question>" --option <a> --option <b>`. The option's label, or your own text, reaches the room as a normal message. An option that starts with `/`, `!`, `#` or `@` would run as a command in Claude Code, so it is never sent: answer that one in the tab.

**What stays in the terminal.** The panel keeps **Open in terminal** for these:

- a question form with two or more questions, or a question that takes several answers (multiSelect);
- "Yes, and don't ask again" and "switch to auto mode", which the lounge never offers;
- a permission whose input was cut at 4 KB: the panel shows what it has and offers only **No**;
- several prompts waiting at once, such as subagents asking in parallel;
- a permission for any other tool (the panel shows it without buttons);
- a typed answer to a question that spans several lines or starts with `-`;
- a question whose text or options hold hidden or control characters (the panel shows them as `?`);
- maître's own notes, such as "still starting"; the folder-trust question of a new project is the exception, with its own two buttons (see [The first launch](#your-first-reception-works-today)).

**How an answer is sent.** Before sending a key, maître checks that the room is still on the prompt you saw:

- the same prompt, by its id;
- the backend shows the room waiting on you, read right then (herdr detects it; in tmux it comes from the room's hooks);
- the prompt on the room's screen matches it: the question and its options in order, each with its label as the room wrote it and its description (its markdown marks may be dropped, and a long one cut short with …), or the tool with its command or file. It is read by its text, not its colours, so it works in any Claude Code theme. Free text is the exception: maître types it only into a field that shows Claude Code's own placeholder drawn dim, as the dark theme does, so a draft is never typed into; in a theme that draws it otherwise, type your answer in the tab. An option whose label wraps onto a second row (a long label in a narrow pane) cannot be told from a shorter label with a description, so it is answered in the tab.

If anything differs (the room moved on, an overlay is up, the panel was stale), nothing is sent and the panel tells you to answer in the tab. After sending, maître waits up to 10 seconds to see the prompt leave the screen, and says "may not have been delivered; check the room" rather than claim an answer it could not see land. One answer or message goes to a room at a time.

**The conversation tab.** A room's panel has a **Conversation** tab with its latest turns, read from its Claude Code transcript (8 KB at most, shown as text), and a field to write to the room (Enter sends, Shift+Enter starts a new line).

- Like `maitre room send`, a message is never typed over text you left in the room's input box: it is refused, and you send or clear that text in the tab first.
- A message that cannot be confirmed says so, rather than claiming it was sent. While one message is on its way to a room, another one to it is refused rather than sent after it.
- While the room waits on a permission or a question, answer that first. While it waits on its own `maitre status blocked` question, a message counts as the answer.

**Desktop notifications.** When a room starts to need you, the lounge sends one desktop notification for it, with `notify-send`.

- **A question with one answer, and the room's own question:** up to three of the options as buttons, plus **Open lounge**. A button shows at most 40 characters, so two options that would read the same there get no button.
- **A permission or a form:** only **Open lounge**.

A button goes through the same checks as the panel. If you already answered in the panel, the button is refused, and a second notification says how it went. Where `notify-send` has no buttons, you get a plain notification. The bell keeps ringing either way.

**Rooms opened by hand** with `maitre room run` are not registered rooms, so the answers, the conversation and the message field work only for rooms maître opened: a hand-run room's panel shows what it asks without buttons and says to answer in its terminal, it has no **Open in terminal** button (the room runs in the terminal you started it in, which maître does not know), and its desktop notification offers only **Open lounge**. A room maître opens is told from one run by hand once its record is written, a few seconds after it starts; a notification for a block raised before that waits for it, up to the 10 seconds a room spends in the lobby. **In the demo** your answers stay on the page.

**What a close records.** Every close appends one line to `$MAITRE_HOME/state/outcomes.jsonl`, readable only by you, whether it comes from the janitor, `maitre room close`, or a merged or closed PR.
- **The line holds** the room, its project, task type and model, when it opened and closed, its PR state, and how many times it asked for you while open (not counting an earlier room of the same name). It also says:
  - how the close happened: by hand (`maitre room close`), idle (the janitor, on a room still running), stopped (the janitor, on a room whose Claude was no longer running), merged, or PR closed;
  - how many times the room was parked and woken, how long it was parked, and how long its Claude had been stopped when it closed;
  - whether the room came from the router or was opened by hand, and the model the routing table gave for its task type (which can differ from the model it ran on).
- **A room's PR is followed for 14 days** after it closes for good. About every 15 minutes the lounge asks `gh` for the PR's state, and a change (merged, closed) adds a small update line to the file. A room with no PR on file, such as one closed by hand, has its PR looked up by branch. The follow-up stops at a merge, after 10 failed `gh` or `git` checks (a failure counts at most once an hour, and a check that works clears the count, so an outage of a few hours does not end it), or after the 14 days, and it never raises a notice, a dance or an event.
- **The file stays small.** At 1 MB it is renamed to `outcomes.jsonl.1`, and the older `.1` is deleted without asking. That keeps about 1,700 to 3,400 lines, two to four months at 30 rooms a day.
- **What a line never holds:** the request text, the transcript, the branch or a PR link. Each line is capped at 2 KB.
- **`maitre stats`** reads the file and prints the numbers: three tables (`Routed`, `Opened by hand`, `Origin unknown`) with one row per task type and model, covering the rooms closed in the last 90 days (`--days <n>` changes it). Counts only, no request text. The file can be deleted at any time: stats starts again from empty, and a failed write never stops a route or a close. Above them it prints the table in force: each task type, its model and whether it comes from `routing.json` or from your override, with any warning about the override. Nothing writes `config/routing.json` or feeds the router from it; with `routing.learn` on, it also prints [suggestions for the table](#your-first-reception-works-today).
- **Your own sessions as context.** `maitre history import [--days <n>] [--dry-run] [--yes]` (90 days by default) reads the Claude Code transcripts of your own sessions, so that stats can show how the models you pick yourself do.
  - **What it reads:** interactive sessions (`claude-desktop` or `cli`) changed in the window. It leaves out maître's own rooms, sessions run in a temp dir, and any session not quiet for 6 hours. `--dry-run` only counts and prints what it would do. Otherwise it asks before it starts (`--yes` skips the question), because each new session costs one Haiku call to name its task type. The calls run with `--no-session-persistence`, so they leave no transcripts or sessions of their own.
  - **What it writes:** only `$MAITRE_HOME/state/history.jsonl` (readable only by you) and `history.salt`. Nothing is written under the Claude config dir. Claude Code itself still updates its own caches and the counters in `~/.claude.json` on every run, as it already does for maître's router.
  - **What a line holds:** a hashed key for the conversation, its source (`claude-code`), whether it was a code session (a project and a branch other than a base branch: `main`, `master`, `dev`, `develop` or a detached `HEAD`) or scratch, the project name, the task type (and whether it was guessed), the model, when it started and its last activity, and its PR state. **What it never holds:** the prompt, the transcript, the branch, the path, a PR link or a session id.
  - **One line per conversation:** the key is an HMAC, with a random salt in `history.salt` (0600), of the id of the conversation's first prompt line (or of the transcript's file name when that line has none). A resumed conversation, which Claude Code continues in a new transcript file, is imported once, from the file with the latest activity; a later file of a conversation already imported adds nothing.
  - **What the salt does not hide:** it keeps a key from being recomputed from an id, but the start and last-activity times are exact, so anyone who also has your transcripts can match a line to its session by its times.
  - **Follow-up:** a conversation whose PR was `OPEN`, or that had none (scratch included), is checked again by later imports, with `gh` only, while the latest activity in its files is under 14 days old. This needs a branch other than a base branch and a PR link in the transcript. It takes the PR links from the conversation's file with the latest activity and matches them against any branch the conversation used, skipping a file it cannot read. A transcript that has since grown past 256 MiB is still followed.
  - **The file stays small:** at 1 MB it is renamed to `history.jsonl.1` and the older `.1` is deleted, as with the outcomes. Delete it at any time to start over (delete `history.jsonl.1` with it).
  - **In stats:** a separate section, `Outside maître (your picks)`, never added to the routed rooms and never read by the router. These models were picked by you, so their numbers reflect the tasks you gave them, and are not evidence that a model suits a task type.

## Every Claude Code session (the plugin)

Rooms are sessions maître started. The sessions you start yourself, in the Claude desktop app or in a terminal, are not rooms, and maître can still show them and, with a plugin, answer their prompts. The plugin is optional: everything above works without it.

**Install it.** `./setup` asks on a terminal, each time you run it while the plugin is not installed, whether to install it, saying what you get with and without it (it does not ask with `--yes`, `--no-plugin` or `--dry-run`). The commands it runs are the ones below, and setup prints each as it runs it. To say yes up front:

```sh
./setup --plugin      # claude plugin marketplace add danielrdg/maitre, then claude plugin install maitre@maitre --scope user
```

- **Only with your yes.** `--plugin`, or `y` to that question, installs it. `--yes` alone never does, and `--no-plugin` skips the question and runs no `claude plugin` command at all, not even an update.
- **Kept current.** When `claude plugin list` shows `maitre@maitre`, every `./setup` run without `--no-plugin` runs `claude plugin update maitre@maitre`. A lounge that finds an older plugin says "update maître's plugin: claude plugin update maitre@maitre" on that session's panel.
- **No Claude Code file is edited by maître.** The plugin goes in through Claude Code's own `claude plugin` command. Setup also writes `~/.config/maitre/runtime.json` (mode 0600, under `$XDG_CONFIG_HOME` when it is set to an absolute path), which tells the plugin which Node and which maître folder to use; run `./setup` again when that Node version is removed or `MAITRE_HOME` changes. `--dry-run` prints all of it and changes nothing.
- **From a checkout.** `claude plugin marketplace add ./` from the clone, then `claude plugin install maitre@maitre --scope user`, installs the plugin from your local copy instead of GitHub. `./setup --plugin` always installs from GitHub (`danielrdg/maitre`), and `claude plugin update` then follows that repository.
- **Only sessions started after the install are answerable**, or after `/reload-plugins` in a session that was already open. A session that predates it is shown, but without buttons.
- **It never double-counts.** The plugin does nothing inside a room, the reception or the router, which report themselves, and does nothing for a session that is not interactive. A hook that cannot reach the lounge (stopped, restarting, an old plugin) exits quietly and the session asks its own dialog, as if maître were not installed.
- **What it costs a session.** The hook runs once per hook event, as a short Node process, with a budget of 300 ms for its ping and its POST to the lounge. Measured, its median start was under 100 ms on an idle machine and 121–124 ms under load (a load average of about 10). A permission prompt also waits for your answer, up to 590 seconds, as the session's own dialog would.

**What the lounge shows without it.** The lounge reads Claude Code's own list of live sessions every 5 seconds, so a session with no plugin events still shows up, on the floor of the project its folder belongs to (the scratch floor if none), labelled with the session's name (else its folder's name). It is working, waiting for you or ready, and rings the bell when the session says it waits for you. Its panel also shows the start of the session's last reply, read from its transcript. The panel then says "No plugin events from this session, so the lounge only shows it" and offers no answer buttons: answer in the session.

**What it shows with it.** The same figure, with the full state (working, waiting on a prompt, ready), its subagents at the slot machines, and the prompt itself: the question and its options, or the command or file a permission is for, always as plain text. The session's own prompt text is never sent to the lounge; its title is the registry's name for it.

**How a prompt is answered.**

- **A permission.** For any tool except plan approval you get **Yes, this time** and **No**, and, for No, an optional reason that Claude sees as the reason for the denial. The card shows every field of the tool's input: the command or the edit, and each other field as `name: value` (a file path, a description, a flag). A permission whose input was cut at 4 KB, or is longer than the card's box shows (more than 12 lines), offers **No** only. Plan approval (`ExitPlanMode`) and a shell command that asks to run outside the sandbox (`dangerouslyDisableSandbox`) are approved in the session.
- **A question.** One question that takes one option shows one button per option. There is no free-text field for a session.
- **Everything else** is read-only, "answer it in the session": a form with several questions, a question that takes several answers, a question with hidden or control characters, and any prompt only the registry saw.
- **Only while the prompt is still the session's.** The card has buttons only while the prompt is the session's current one and the plugin's hook was heard from in the last 35 seconds. After a restart of the lounge, or when a hook was killed, a replayed prompt is read-only, and it closes at the next registry scan that no longer shows the session waiting.
- **If the session answers first**, in the app or the terminal, the card closes. A click that arrives afterwards, or that the session never collected, is dropped, never typed into the session later; the panel says to answer in the session ("sent, but the session has not picked it up yet; check it" when the click was made but not collected within 3 seconds).
- **The hook waits up to 590 seconds** for an answer. When the time is up, the session shows its own dialog.
- **Desktop notifications** offer the same buttons as the panel, with no reason field, except that **Yes, this time** is offered only when the notification shows the whole of what it approves: a shell command on one line, short enough to fit the notification, with nothing else that changes what runs. Any other permission gets **No** and **Open lounge**.
- **A card that changes under your pointer** (a newer prompt of the same session) ignores clicks for 0.8 seconds, so a click meant for the old buttons does not answer the new prompt.
- **What the plugin answers, and when.** A permission prompt reaches the plugin only when the session is going to ask you, which is Claude Code's ask mode. In a mode that allows the tool without asking (bypass, say), nothing asks and there is nothing to answer. A question reaches it in any mode.

**Open the session.** The panel's **Open in terminal** brings the session's own pane forward and opens a terminal on it:

- **In a herdr pane,** it focuses the pane's tab and opens a terminal on herdr's session. It is tab-level: it brings the tab forward, not necessarily the pane inside it. A session in herdr's default session (the one without a name) has no button.
- **In a tmux pane,** it selects the window and the pane and attaches a terminal. It needs tmux's own socket (the `TMUX` the session was started with) to be one of yours.
- **A plain terminal has no button.** Its panel says the window cannot be brought forward.
- **The Claude desktop app has no button either.** The lounge cannot take you to the exact conversation in the desktop app on Linux, so its panel says to switch to the app. There is no "Open in app" button.
- **Two live processes under one session id** (a copy resumed twice, say) make the target ambiguous, so neither the open button nor the message field is offered.

**Write to the session.** A session in a herdr or tmux pane, with exactly one verified pane (the one **Open in terminal** takes), shows a message field at the foot of the Conversation tab. The text is typed into that pane, so it reaches the session as your own words and can count as your answer or approval. The panel says it "arrives as if you typed it in the terminal".

- **Why not the messaging socket.** Claude Code labels every line written to a session's messaging socket as a message from another session, and a session rightly refuses to take that as the user's own words (an approval, say). The lounge no longer writes to that socket.
- **Not for the desktop app, nor a plain terminal.** They have no pane the lounge can type into, and show no field: the desktop app's panel keeps the note to switch to the app, and any other session without the field ends its Conversation tab with "Answer it in the session".
- **Only the session's own pane.** Right before typing, the lounge checks that the pane holds this very Claude: the pane's terminal is the one Claude reads from, the pane's process is Claude or one of its parents, and Claude is in front on that terminal (not suspended, no other program running over it). tmux says which terminal and process a pane has (`display-message`); herdr says it with `herdr pane process-info`. The registry's entry must still name the same process the panel was built from, and the pane is taken from that process's environment as it is now. These checks run right before the paste (or herdr's `send-text`), and the binding once more right before `Enter`. Anything that does not match is refused, and nothing is typed (or, after the paste, `Enter` is not pressed).
- **What is typed, and how.** In tmux the text goes to tmux's stdin (`load-buffer`) and is pasted into the pane (`paste-buffer -r`). In herdr it is `herdr pane send-text`, in the herdr session the pane lives in. The lounge then reads the input box back, and presses `Enter` once only when the box holds exactly the text and the session is still idle with nothing to answer. Otherwise it says "the text is in the session's input box but was not submitted; check the session" and presses nothing. This also catches Claude Code's vim mode in NORMAL, which eats letters as motions and shows no marker. The text is never in a command line of tmux, and a text that starts with `-` or ends with `;` arrives intact in tmux.
- **When it refuses, and types nothing.** Every check runs right before typing:
  - the registry says the session is `idle` and waits for nothing, and the lounge shows no prompt for it ("the session is busy" or "waiting for an answer"); in herdr, herdr must also call the agent idle;
  - the pane is not in scroll or copy mode (tmux), and its prompt line is empty: a grey suggestion does not count, a half-typed draft does, and the lounge refuses when it cannot tell;
  - the session's transcript is found, so the delivery can be checked;
  - the text has no carriage return, does not start with `!` (it would run a shell command with no permission prompt), `#` or `?` (they switch Claude Code's prompt to another mode), or `/` (a command; not offered yet, type it in the terminal), does not end with a backslash (Enter would add a line instead of sending), does not start with `-` in herdr (not measured against a real Claude yet), and passes the same length and hidden-character limits as a room's message;
  - one message at a time per pane: a second one is refused while the first is being confirmed.
- **"Typed" is checked.** The lounge waits up to 6 seconds for a new user line with exactly that text (spaces at the ends aside) in the session's transcript, past where the file ended before the typing, typed by a person and not a message from another session. The plugin's `UserPromptSubmit` is no proof: the plugin strips the prompt from it. If the line shows up the lounge says the session received it; if not, it says "typed into the terminal, but the session has not shown it yet; check the session", and it never presses `Enter` again. A paste or an `Enter` cut off by the lounge's own time limit may still have reached the pane, so the lounge says to check it rather than "not typed".
- **Not verified.** The keystrokes were measured in a spike on throwaway sessions (see `docs/spikes/2026-12-03-follow-up-as-user.md`), and herdr's `send-text`, `send-keys enter` and `process-info` on a plain shell pane; this build's own tests use a fake `tmux` and a fake `herdr`, and nothing here ran against a real Claude Code pane. Custom keybindings are not detected. Between the read-back and the `Enter` a prompt can still open; the confirmation catches it after the fact.

**Which sessions appear.**

- **Shown:** sessions from a terminal (plain, tmux or herdr) and from the Claude desktop app. Claude Code tells the plugin which one it is (`cli` or `claude-desktop`).
- **Not shown:** `claude -p` and other headless runs (they report `sdk-cli`, and a session Claude Code lists as not interactive is not shown, except in a narrow race: a line that comes after the 5-second wait but before the next scan of Claude Code's list can show it once), IDE sessions (their entrypoint was never measured, so they are left out), sessions working inside `$MAITRE_HOME`, and rooms, the reception and the router, which are already in the lounge as themselves. A session that starts inside a room, such as a background session, stays with that room and is read-only.

**A session leaves** a few seconds after its process is gone (two scans, 10 seconds), or when it ends. A session the registry never listed leaves at its end, or after 30 minutes without an event, even while it is waiting on a prompt.

**What it keeps.** The lounge writes each session's events to `$MAITRE_HOME/state/sessions/<session id>/events.jsonl` (readable only by you): the tool inputs (shell commands, file paths, snippets), questions and answers and the last assistant message, trimmed, and never your prompts. At 1 MB the file rotates to `events.jsonl.1`, and the folder of a session that is not live is removed after 24 hours with no event. Delete it by hand at any time.

**The real test.** An opt-in test drives a real throwaway `claude` through all of this: an allow from the lounge, a deny with a reason, a follow-up refused for a session with no pane, and the two entrypoint cases (`claude -p` never reaching the lounge, a terminal session reporting `cli`). It runs on your machine only with `MAITRE_E2E_CLAUDE=1`, spends real model calls (haiku) and uses your real login, so:

```sh
npm run build && MAITRE_E2E_CLAUDE=1 node --test dist/test/session-e2e.test.js
```

It takes about five minutes. Its temporary folder sits under `$XDG_RUNTIME_DIR` (else `~/.cache/maitre-e2e`, mode 0700), not `/tmp`, so the folder-trust entry it leaves cannot point at a path another user could create, and it approves the permission only when the command is exactly the one it asked for. The folder is removed, but Claude Code's own files are not: a run leaves a throwaway transcript folder per run under `~/.claude/projects` (named after the temporary path) and a folder-trust entry for that path in `~/.claude.json`. Delete them by hand if you mind. Without the variable, the file is skipped.

**Not covered.** macOS, IDE sessions, any "Open in app" for the desktop app, and a question answered through maître's own hook: the real test answers permissions only, and questions were tried only in the early spike, with a throwaway hook.

## Security model

maître runs as you, on 127.0.0.1, behind a random token in `$MAITRE_HOME/lounge.json` (mode 0600). What that does and does not protect:

- **Any process running as you can approve a prompt.** The token is the key to the lounge's API, so a program of yours that reads `lounge.json` can answer a session's permission as you would. That includes a Claude Code session itself. To keep Claude's own file tools away from it, add a deny rule for reading `~/.maitre/**` (for example `Read(~/.maitre/**)` under `permissions.deny` in your Claude Code settings; maître never writes them for you). A shell command can still read the file unless Claude Code's sandbox blocks it. For the same reason, never approve from the lounge a command that asks to run outside the sandbox (`dangerouslyDisableSandbox`); the lounge does not offer **Yes** for one.
- **The browser cookie is the token.** The lounge window keeps it in an HttpOnly cookie named after the lounge's port. Browsers do not isolate cookies by port, so another local server on 127.0.0.1 that your browser visits receives it too.
- **The plugin talks only to a lounge that proves itself.** Before it sends the token or a session's events, the hook pings the lounge's port with a random nonce and needs back an HMAC, under the token, of that port and nonce. maître's own commands check the same before they send the token. It reads `lounge.json` and `runtime.json` only when they are yours and neither group nor others may write them, starts only a `node` that is yours or root's and that neither group nor others may write, and the lounge releases `lounge.json` when it stops (Ctrl+C, `SIGTERM` or a closed terminal).
- **What is on disk.** Each session's events go to `$MAITRE_HOME/state/sessions/<id>/events.jsonl`, mode 0600, up to 1 MiB plus one rotated `events.jsonl.1`. They hold tool inputs up to 4 KiB (shell commands, file paths, snippets), questions and answers, and the last assistant message (500 characters), never your prompts. A session's folder is removed 24 hours after it ends.
- **Only the lounge's page types as you.** The follow-up route (`/api/sessions/<id>/message`) takes the browser's cookie or ticket only; the token header, which any process of yours can present (a session's own hook included), gets 403 there.
- **A follow-up to a herdr session is briefly in the process list.** herdr takes the text as an argument of `herdr pane send-text`, so for the moment herdr delivers it, any process on the machine can read it with `ps`. tmux gets it on stdin and never shows it.
- **The conversation tab shows little of a tool call.** A shell command shows only its program and a plain first word (`Bash git status`, `Bash npm …`), and any tool line has `Authorization:`, `Bearer …`, `token=`, `key=`, `secret=`, `password=` and `*_KEY=`/`*_TOKEN=` values replaced with `…`.
- **The plugin comes from GitHub.** It is installed from the `danielrdg/maitre` marketplace on GitHub, and every `./setup` run updates it from there. Its hook runs with your permissions in every Claude Code session you start. Install it from a checkout instead (see above) if you want to read each version before it runs.

## Removing the plugin

`./setup --uninstall` removes what setup wrote, including the runtime pointer (unless you changed it), but it never touches the plugin: when the plugin is installed it only prints the command. With `--no-plugin` it prints nothing about the plugin.

```sh
claude plugin uninstall maitre@maitre
```

Run it yourself. With the plugin gone, your sessions keep working as before, and the lounge still lists them, read-only, from Claude Code's own list of live sessions. Stopping the lounge does not affect them either: the plugin's hook finds no lounge and exits quietly.

## Watch a real room by hand (works today)

Run the lounge without `--demo` in one terminal, and open a room in another, from the folder you want Claude Code to work in:

```sh
maitre lounge                                         # terminal 1: the lounge, live
maitre room run fix-login -- --permission-mode auto   # terminal 2: Claude Code, as a room
```

Both commands use `maitre` from your `PATH` (`npm link`, above), because the room runs in your project's folder, not in the clone.

`maitre room run <name>` starts your own `claude` with maître's hooks for that session only (passed with `--settings`; your global Claude Code settings are not touched) and a short note in the system prompt. Anything after `--` goes to `claude`, except `--settings` and the `--append-system-prompt` flags, which maître sets itself. The room walks in with a coffee and waits in the lobby for about 10 seconds (the time a room maître opens itself takes to get its floor). A room started by hand has no project, so it then takes the lift to the **scratch** floor, where it plays cards while it works, sends its subagents to the slot machines, rings the bell when a permission or a question waits for you, and waits at the bar when its turn ends. It switches to whisky when it opens a PR and walks out when you leave Claude Code. You answer in the room's terminal: a room run by hand is not registered with maître, so the lounge cannot answer it or write to it. Open as many rooms as you like, each with its own name: two rooms open at the same time must not share one, and names that differ only in case or punctuation (`Fix Login`, `fix-login`) count as the same.

Inside a room, the agent can say what it is doing with `maitre status`, which maître puts on the room's `PATH`. The system prompt asks it to run `maitre status waiting "<what>"` when it waits on something outside its control (CI, a build, a review bot), which sends it to the terrace, and `maitre status working "<what>"` when it resumes. `maitre status blocked "<question>" --option <a> --option <b>` rings the bell with that question and its options. `maitre status holding "<item>" --until 18:00` (or `--for 2h`, or a date-time) says the room's work is done except one named item that must wait: merge only after 18:00, check that it reached production, wait for the release PR. A hold needs a reason and an end at most 7 days away; anything else is refused. `--until 18:00` given after 18:00 means 18:00 tomorrow. The system prompt tells the room to use it only for such an item, and to simply stop when it is done. See [holds](#holds). The command only works inside a room: it reads the room name from `MAITRE_ROOM`, which `maitre room run` sets.

Rooms write their events to `~/.maitre/state/rooms/<room>/events.jsonl`, and the lounge reads them from there. Set `MAITRE_HOME` to use another folder; the lounge and the rooms must use the same one. To see a room without starting Claude Code, replay the recorded hook events into a running lounge. Always set `MAITRE_HOME` for both commands (the replay script refuses to run without it), so the replayed room never lands in your real `~/.maitre`:

```sh
MAITRE_HOME=/tmp/maitre-try node bin/maitre lounge     # terminal 1
MAITRE_HOME=/tmp/maitre-try node scripts/replay-events.mjs test/fixtures/hook-events.jsonl --room replay --delay 800   # terminal 2
```

The replayed room is a room run by hand too: it waits in the lobby for about 10 seconds, then goes up to the scratch floor.

A room's `events.jsonl` holds what its hooks saw: the start of each prompt, tool inputs (shell commands, file paths, snippets of edited files), questions and their answers, and the last assistant message. It stays on your machine, readable only by you (mode 0600); the lounge serves only the room state it derives from it, on 127.0.0.1 and behind its token. To clean up, delete a room's folder (`$MAITRE_HOME/state/rooms/<room>`, where `MAITRE_HOME` is `~/.maitre` unless you set it) or the whole `$MAITRE_HOME/state`.

A room leaves the lounge when Claude Code ends, even after a crash, because `maitre room run` reports the exit. If `maitre room run` dies too (a reboot, an out-of-memory kill, `kill -9` on its process group), the lounge sees that its process is gone or that the machine has restarted, and treats the room as exited. Rooms started by an older maître recorded neither: delete `$MAITRE_HOME/state/rooms/<room>` to remove one. Deleting a room's folder takes it out of a running lounge.

## One-step setup (works today)

```sh
git clone https://github.com/danielrdg/maitre
cd maitre
./setup               # builds maître, asks where your repos live, installs the service and, on Linux, the app icon and the Super+M prompt
```

On Windows, run `setup.cmd` (in PowerShell, `.\setup.cmd`) with the same arguments wherever this guide says `./setup`. It runs `npm ci` when `node_modules` is missing and `npm run build` every time, then `maitre setup`.

`./setup` needs Node.js 20 or newer. It runs `npm ci` and `npm run build` when needed, then `maitre setup`. Setup first checks for `claude`, `git` and at least one [room backend](#room-backends-works-today): if something is missing it prints how to install it and stops (`--yes` warns and goes on; `--dry-run` only warns). It then:

1. **Asks where your repos live** (comma-separated; the default is the roots you already configured, or else whichever of `~/code`, `~/src`, `~/projects`, `~/dev` and `~/git` exist), prints the folders it will index and how many projects they hold, saves them in `$MAITRE_HOME/config.json` and indexes them. With `--yes` or without a terminal it takes the default without asking; pass `--roots` to pick others. With none of those folders, it indexes nothing and says to run `maitre index --root <dir>`. On a terminal it first says how many Claude Code sessions you ran in the last 90 days and in how many projects; when no root is configured yet, the default also holds the folders those projects are in (never your home folder itself).
2. **Installs the command.** `$MAITRE_HOME/bin/maitre` is a small wrapper with the full path of your Node, because the app icon, the shortcut and systemd do not load nvm. Run `./setup` again after you remove that Node version or move the clone; until then the wrapper only says so (on the terminal, and as a desktop notification for the icon and the shortcut). A copy goes to `~/.local/bin/maitre` for your terminal, so you don't need `npm link`; if a file setup did not write is already there, it is left alone.
3. **Installs the lounge as a login service:** a `systemd --user` unit named `maitre` that runs `maitre serve` (the live lounge, with no window) when your desktop session starts and restarts it if it fails. It waits for the desktop (`graphical-session.target`) so the rooms it starts can open a browser; after a login with no desktop (SSH) or on a desktop that never reaches that target, `maitre open` and `maitre prompt` start the service when you need it. The unit keeps the `PATH` you had when you ran setup, so it finds `claude`, your room backend and `git`. Stopping or restarting the service leaves your herdr or tmux server and its rooms running (on Linux with a systemd user session).
4. **Installs the app icon:** "maître" in your app list opens the lounge window; right-click it for **Open in terminal**, which runs `maitre`.
5. **Registers Super+M on GNOME** to open the quick prompt. GNOME uses Super+M (and Super+V) to show the notification list; setup takes Super+M out of that GNOME shortcut, tells you, and `--uninstall` puts it back. If another shortcut already holds the key, setup skips this step and says which one; pick another with `--shortcut '<Super><Shift>m'`.

Every file setup writes carries the line `# Managed by maitre setup`, and setup never overwrites a file without it. The one exception is the plugin's `runtime.json`, which is JSON and cannot hold that line: setup records its SHA-256 in `$MAITRE_HOME/installed.json` and treats it as its own only while it still has that hash (or the content setup would write). It also leaves alone a `runtime.json` that another user owns, or that group or others may write and setup did not write; one of its own that became group-writable is rewritten private (0600). Run it again whenever you like (after a `git pull`, say): it updates its own files and restarts the service. Other flags: `--roots <a,b>`, `--no-shortcut`, `--no-service`, `--plugin` and `--no-plugin` (see [Every Claude Code session](#every-claude-code-session-the-plugin)), `--yes` (ask nothing, and go on when a tool is missing), and `--dry-run`, which prints every file, command and setting it would touch and changes nothing.

On a terminal, when you have such sessions, setup then offers to import them as context for `maitre stats` (`maitre history import`): a dry run shows how many it would classify, at one Haiku call each, and nothing is classified unless you answer `y`. With `--yes`, `--dry-run` or without a terminal, setup does not read your sessions or offer the import.

Setup ends with a `Next:` block: the `PATH` line when `~/.local/bin` is not on yours, then `maitre`.

maître's windows, the quick prompt and the terminal button are tested on Ubuntu with GNOME 46 on X11, and the shortcut step is written for GNOME. On other desktops setup installs everything except the shortcut and prints the command to bind by hand (see [Without a terminal](#without-a-terminal-works-today)). Wayland sessions are not tested; there the prompt window may not center itself.

**On macOS and Windows** steps 1 and 2 are the same, and steps 3 to 5 differ:

| | macOS | Windows |
|---|---|---|
| The command | the same wrapper as on Linux | `maitre.cmd`, in `$MAITRE_HOME/bin` and `%USERPROFILE%\.local\bin` |
| The login service | a LaunchAgent, `~/Library/LaunchAgents/io.github.danielrdg.maitre.plist`, loaded with `launchctl bootstrap gui/<uid>`; it starts at login and restarts after a failure | `maitre-lounge.cmd` in your Startup folder (`shell:startup`), which needs no administrator rights; it starts at your next sign-in and does not restart after a failure |
| Its logs | `$MAITRE_HOME/serve.log` | `$MAITRE_HOME/serve.log` and `serve.err.log` |
| The app icon | none: use `maitre open` | none: use `maitre open` |
| The shortcut | setup prints the command to bind by hand | setup prints the command to bind by hand |

On macOS the LaunchAgent keeps the `PATH` and `MAITRE_HOME` that setup saw, like the systemd unit; on Windows it gets your sign-in environment, plus `MAITRE_HOME` if it was set. `maitre doctor` checks the LaunchAgent on macOS and, on Windows, that the Startup file exists. `--uninstall` unloads and removes the LaunchAgent, or removes the Startup file; on Windows a lounge already running keeps running until you sign out. Without the service, or until it starts, `maitre open` and `maitre prompt` start the lounge themselves.

The next two paragraphs describe the Linux service.

**The service.** `systemctl --user status maitre` shows it, and it logs with `journalctl --user -u maitre`. Without the service (`--no-service`, or no setup at all), `maitre open` and `maitre prompt` start `maitre serve` in the background themselves and it logs to `$MAITRE_HOME/serve.log`. One lounge runs per `MAITRE_HOME`: a second `maitre serve` sees the first, says so and exits without an error.

The service does not read your shell profile. It gets the `PATH` and `MAITRE_HOME` that setup recorded, plus what your desktop session gives every user service. A login saved by `claude` itself (in your home folder) works there; when it has expired, the router's error says so, quoting `claude`'s own message. A variable you export only in your shell profile, such as an API key, `ANTHROPIC_BASE_URL` or `CLAUDE_CONFIG_DIR`, does not reach the router call for requests from Super+M or the lounge, nor the rooms when the service is the one that started herdr or tmux, or opened the terminal window.

**The access token.** The lounge keeps its port, a random token and its process id in `$MAITRE_HOME/lounge.json`, readable only by you. The token is kept while the lounge comes back on the same port, so open windows keep working across restarts. When it starts on another port, it makes a new token, and a window of the old port must be opened again. To rotate it, stop the lounge (`systemctl --user stop maitre`), delete `$MAITRE_HOME/lounge.json`, and start it again. The token is not in a window's URL: `maitre open`, `maitre prompt` and `maitre` ask the lounge for a ticket that works once, within 60 seconds, put it in the window's command line, and the page trades it for the token as the usual cookie.

**Who maître trusts.** maître assumes a single-user desktop: nobody else has an account on the machine. On a shared machine, another local user can read a window's ticket from the process list while Chrome starts and redeem it first, or take the lounge's old port after a restart moved the lounge and receive an open window's cookie. A redeemed ticket gives them the token, which lets them open rooms that run as you, and it stays valid until the lounge changes port or you rotate it as above. The cookie taken on the old port stops working, because the move made a new token. A ticket opened by a window that already holds a valid cookie is not used up, so it can still be redeemed for the rest of its 60 seconds.

**Uninstall.** `./setup --uninstall` stops and disables the service, removes the files setup wrote (it leaves any you changed, and says so), removes its shortcut and gives Super+M back to GNOME. It keeps maître's data in `$MAITRE_HOME`: the config, the project index, rooms, requests, worktrees and the vault with the minutes (and a `vault` you set elsewhere); delete that folder by hand if you want it gone. If a setting cannot be undone right now (no `gsettings`, for example), it keeps `$MAITRE_HOME/installed.json`, says what is left, and you can run `./setup --uninstall` again later.

## Without a terminal (works today)

After `./setup` you can use maître without opening a terminal:

- **Super+M** opens a small prompt in the middle of the screen. Type a request and press Enter; Esc closes it. The answer shows in the window, which closes itself 3 seconds after the request reaches a room. It stays open when the maître asks you a question (type the answer and press Enter), when the room needs you (below), or on an error.
- **Click the maître** at the reception desk in the lounge for the same thing in a pixel text box. His answer shows in a speech balloon, and a new room walks in through the door.
- **The room's answer.** A room's panel shows the start of its **last reply** (about 500 characters, less for long accented or non-Latin text) once it finishes a turn, so a short answer needs no terminal; the next message to that room clears it. Its **Conversation** tab shows the latest turns and lets you write to the room, and a room that needs you can be answered from its panel or from the desktop notification (see [Answering from the lounge](#answering-from-the-lounge-works-today)).
- **Open in terminal.** Click a room in the lounge, then **Open in terminal**: with herdr or tmux, a terminal opens on the session, on that room's tab or window. It uses `x-terminal-emulator`, or `gnome-terminal`. A [terminal-window room](#terminal-windows) already has its own window.
- **The icon** opens the lounge; its **Open in terminal** action runs `maitre` in a terminal.

The prompt and the maître in the lounge send your request straight to the router and to `maitre dispatch`, the same code the terminal reception runs, so requests from all three share one numbering. When the router asks a question, your answer is routed together with everything said before it. Unlike the terminal reception, they only route requests: they cannot list rooms or close one ("close fix-login" works in the terminal reception or with `maitre room close fix-login`). One request runs at a time; up to three wait, and more get "the maître is busy, try again". The text of the prompt and of the windows opened from the icon, the shortcut or `maitre` follows your locale (`LC_ALL`, else `LC_MESSAGES`, else `LANG`): Portuguese when it starts with `pt`, English otherwise. The router writes its questions in the language of your request, and in that language when it cannot tell; it asks only when it cannot pick a project or a room, since a room can look the rest up with your own tools. Other messages from the router and dispatch (like "the maître is busy") stay in English. To pick one, set `"lang": "pt-BR"` or `"lang": "en"` in `$MAITRE_HOME/config.json`.

**A new project's first room.** Claude Code asks whether you trust the folder the first time a project gets a room, and maître never answers that for you (see [The first launch](#your-first-reception-works-today)). The answer in the prompt or the balloon then ends with "answer the folder-trust question in the lounge or its tab", and the room rings the bell in the lounge. Click the room and press **Trust this folder** (or **No**, which makes Claude exit), or press **Open in terminal** and answer it there (a lounge window opened while the prompt is still up starts at the prompt's size and grows itself to full size). Later rooms of that project start without asking.

If the lounge cannot start or no window can open, the icon and the shortcut show a desktop notification with the reason.

**Other desktops.** Setup registers the shortcut only on GNOME. Elsewhere, bind this command to a key in your desktop's keyboard settings (setup prints it with your full path):

```sh
~/.maitre/bin/maitre prompt     # $MAITRE_HOME/bin/maitre prompt if you set MAITRE_HOME
```

## The lounge, view by view

The lounge is the point. It is pixel art drawn entirely by code: no sprite sheets, no third-party assets. It uses the [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen) fonts, both under the SIL Open Font License.

**Today** the lounge is a building at night, with three views:

- **The building**, the facade: one lit floor per project with an open room, stacked in floor order, each with its theme in the windows and the silhouettes of its rooms. A floor with a room that needs you blinks red with a "!". The sidewalk holds the queue and the doorman, and the roof holds the smokers. The list on the right names the open floors: click a row, a floor or its call button to ride the elevator there. Four project floors fit; from the fifth on, the facade scrolls (the mouse wheel, or a ride).
- **A floor**, one project's rooms: the **card table**, the **slot machines**, the **bar** with coffee for newcomers and whisky for deliveries, the **moon gate** where Fable, the house advisor, holds court with a cigar (in a live lounge the armchair goes to a room that is working with subagents), the **couch**, the **dance floor** under a mirror ball, and the **musician**, who plays the floor's own style or another on request. Every floor has the same plan in its own party theme.
- **The lobby + terrace**, the places every floor shares: the **sidewalk queue** behind a velvet rope, watched by the doorman; the **reception desk**, where the maître takes requests and rings the bell for the rooms that need you, from every floor; and, on the roof, the **terrace** for rooms waiting on something outside.

**The elevator.** On the facade, the car rides the shaft to the floor you click, then its doors open on that view. The **lift** panel in the corner lists every floor, from the terrace (R) to the lobby (L), and rides there from any view. Only you move the car. A room whose state takes it to another place walks to its lift door, disappears, and steps out at the other end: a room that needs you goes down to the bell, and goes back up to its table once you answer.

**Which view opens.** With two or more open floors the lounge opens on the facade; with one, straight on that floor; with none, in the lobby. A lounge that opened empty moves to that view when its first floor appears, unless you already did something there: a click in the scene, or a request typed to the maître, keeps you where you are. The red **needs you** chip at the top shows in every view: click it to ride to the lobby with that room's panel open.

**Themes.** Each floor wears a party theme, so you recognize a project at a glance: Chinese hall (`hall`), neon casino (`casino`), art deco speakeasy (`deco`), tiki bar (`tiki`), Tokyo karaoke (`karaoke`) and rooftop garden (`garden`). The theme changes the wall, the palette, the light, one signature piece and the musician's default music (lounge in the hall, house in the casino, jazz in the speakeasy, exotica at the tiki bar, city pop at the karaoke and bossa nova in the garden); the plan of the floor never changes.

- A project gets its floor and its theme the first time it has a room: the next floor number, and the first of `casino`, `deco`, `tiki`, `karaoke`, `garden` and `hall` that no open floor wears (a hash of its name when all six are taken). Both stay with the project for good, so a project whose rooms all closed comes back on the same floor with the same theme.
- The **"floor N theme: … ▸"** button on a floor moves it to the next theme and saves it. A theme pinned with [`projects.<name>.theme`](#configuration) shows "set in config" instead, and the button does nothing.
- Rooms without a project share the **scratch** floor, which keeps maître's own Chinese hall, like the lobby and the terrace. So do rooms you start by hand with `maitre room run`, after about 10 seconds in the lobby.
- The musician follows the floor's theme while music is on, unless you picked a style by hand in his menu; a hand pick holds in every view. The facade keeps whatever is playing.

The interface stays out of the way. The stage fills the window; one corner holds **Sound** and **Names** buttons and a **?** that opens the model color legend, the other the view switcher (**building**, **floor**, **lobby + terrace**) and the lift panel. The **demo** menu shows up only with `--demo`. The lounge also speaks Portuguese: `--lang pt-BR`.

## The promotional video

`npm run promo` renders a 54-second square video (1080x1080, 60 fps, H.264 with AAC audio) from the lounge's own scenes, music and sound effects. The texts are in Portuguese unless you pass `--lang en`, and every room in it is made up. It needs Chrome or Chromium (`CHROME_PATH` overrides the lookup) and ffmpeg, takes a few minutes, and writes `dist/promo/maitre-promo.mp4`.

```bash
npm run promo
npm run promo -- --merged <N> --issues-fixed <N> --days <N> --out ~/maitre-promo.mp4
npm run promo -- --qa
```

- `--merged N` adds a numbers card to the closing; `--issues-fixed N` adds the problems the verifier found and the rooms fixed, and `--days N` the period. Pass figures you can back up: without `--merged` there is no card.
- `--lang en` renders every text in English; the default is `pt-BR`. With `--qa`, an English render also fails on Portuguese left on screen.
- `--smoke-line "text"` replaces the caption of the smoking terrace.
- `--out file.mp4` changes where the video is written.
- `--qa` checks the render and writes `qa-sheet.png` (one frame per second) and `qa-report.md` next to the video: duration (50 to 60 s), audio peak under -1 dBFS, no silence gaps and no jump over 6 dB between one second and the next, no black, frozen or flashing frames, every caption and panel inside a 6% margin and no text across the edge of one, no name tag cut, covered or overlapping another, and no figure cut by the edge of the frame. It fails with the list of what is wrong. It cannot judge how a frame looks, so open the sheet too.

All random sources are seeded, so two renders on one machine produce the same file.

## Configuration

**Today** the settings are the CLI flags in [Run the demo lounge](#run-the-demo-lounge-works-today), a few environment variables and one config file:

- `MAITRE_HOME` (default `~/.maitre`): where maître keeps everything it writes: the config, the project index, room events, briefs, worktrees, scratch folders, the queue, the janitor's log and, unless you set `vault`, the vault with the minutes. The lounge, the reception and the rooms must use the same one. Set it before `./setup` and setup bakes it into the wrapper, the service, the icon and the shortcut.
- `MAITRE_HERDR_SESSION` (default `maitre`): the herdr session `maitre` opens (herdr only).
- `MAITRE_TMUX_SOCKET` (default `maitre`): the socket of maître's tmux server (tmux only).
- `MAITRE_HERDR_TIMEOUT_MS` (default `30000`): (herdr only) how long maître waits for a herdr call, in milliseconds, before it kills it (a call that waits on purpose gets longer, or no limit). A value that is not a number above 0 gives the default.
- `MAITRE_TRUST_TIMEOUT_MS` (default `30000`): how long `maitre` waits, in milliseconds, for the Claude in a reception tab it just created to get past startup and the folder-trust dialog. It does not change the wait for rooms. A value that is not a number above 0 gives the default.
- `MAITRE_RECEPTION_MODEL` (default `sonnet`): the reception's model, read when the reception tab is created.
- `$MAITRE_HOME/config.json`: your project roots (`maitre index --root <dir>` adds them), per-project overrides, the doorman's capacity, the janitor's timing, the vault, the seat release and the PR watcher, as below. An invalid value falls back to its default with a warning. maître keeps every top-level key you wrote when it saves the file; an unknown `lang` falls back to English and is not kept.

**Planned** settings are tagged with their milestone. Versioned defaults live in `config/`, tracked in git; anything personal stays in `$MAITRE_HOME`, out of git.

| Setting | Default | What it does | Milestone |
|---|---|---|---|
| Routing table | `config/routing.json` | Maps each task type to a model. Code applies it; a follow-up goes to its room as it is, on the room's model. | **today** |
| `routing.models` | none | `routing.models` in `$MAITRE_HOME/config.json`: a model (`haiku`, `sonnet` or `opus`) per task type, on top of the routing table. See [Which model](#your-first-reception-works-today). | **today** |
| `routing.learn` | `false` | `routing.learn` in `$MAITRE_HOME/config.json`: `true` makes `maitre stats` suggest routing-table changes from the outcome record. It only prints; you apply it. See [Which model](#your-first-reception-works-today). | **today** |
| Project roots | none | `roots` in `$MAITRE_HOME/config.json`: folders `maitre index` scans for repos. `./setup` asks for them. | **today** |
| `exclude` | none | `exclude` in `$MAITRE_HOME/config.json`: folders the scan leaves out, with everything under them, e.g. `["~/old/my-app"]`. Each is an absolute path or starts with `~/`; other entries are ignored with a warning. Run `maitre index` after a change. The projects that stay keep their names. | **today** |
| `rooms.backend` | what `PATH` offers | `herdr`, `tmux` or `terminal`: where new rooms open. See [Room backends](#room-backends-works-today). | **today** |
| Window language | your `LANG` | `lang` in `$MAITRE_HOME/config.json`: `en` or `pt-BR`, for the windows `maitre open`, `maitre prompt` and `maitre` open, and for `maitre lounge` and its URL. `pt`, `pt_BR` and `pt-br` also mean `pt-BR`. | **today** |
| Base branch | the remote's `HEAD` | Per project, e.g. `"projects": { "backend": { "base": "dev" } }`. Worktrees branch from it. | **today** |
| Branch prefix | `maitre/` | Per project, `"branchPrefix"`, to match each repo's convention. | **today** |
| `capacity` | `6` | The doorman's cap on active rooms, a whole number of at least 1. Rooms on the couch or with an open PR don't count. | **today** |
| `janitor.idleHours` | `4` | A room idle this long (any number above 0) with nothing pending closes and leaves minutes; with something pending, it goes to the couch. | **today** |
| `janitor.intervalMinutes` | `5` | How often the janitor (and with it the doorman) runs, any number above 0. Read when the lounge starts: restart it (`systemctl --user restart maitre`) after a change. The other settings apply on the next tick. | **today** |
| `vault` | `$MAITRE_HOME/memory` | Where the minutes and the scratch rooms' files go. It must be an absolute path: `~` is not expanded, so `"~/notes"` falls back to the default with a warning. | **today** |
| `seat.minFreeGb` | 15% of RAM, at most 4 | No new room is seated while less memory than this is available; it queues with the reason. 0 turns this check off. With no seat taken, a room is seated anyway. | **today** |
| `seat.maxPressure` | `20` | No new room is seated while `some avg10` of `/proc/pressure/memory` is above this (Linux only). | **today** |
| `seat.releaseMinutes` | `30` | A room on the couch or with an open PR, quiet this long (any number above 0), gives up its Claude and its seat; it wakes with `claude --resume`. | **today** |
| `pr.pollMinutes` | `2` | How often the lounge looks at the rooms' PRs, any number above 0. Read when the lounge starts, like `janitor.intervalMinutes`: restart it after a change. | **today** |
| `pr.danceMinutes` | `3` | How long a room dances after its PR is merged before it closes, any number above 0. | **today** |
| `pr.autoWake` | `false` | After a PR opens, maître only shows you CI failures and new reviews or comments. Set it to `true` to let maître wake the room and send it one line with the kind of notice and the PR link. | **today** |
| Floor theme | automatic | Per project, e.g. `"projects": { "webshop": { "theme": "casino" } }`: one of `hall`, `casino`, `deco`, `tiki`, `karaoke` or `garden`. It wins over the theme maître picked and over the floor's theme button, which then shows "set in config"; any other value is ignored with a warning. The lounge picks a change up without a restart. The scratch floor always keeps the Chinese hall. | **today** |

The routing table as it ships (`config/routing.json`); the task types are described in [Your first reception](#your-first-reception-works-today):

```json
{
  "simple": "haiku",
  "explore": "sonnet",
  "change": "sonnet",
  "build": "opus",
  "decide": "opus"
}
```
