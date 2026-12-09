# Preparing a repository for the pass

[The pass](../README.md#the-pass) takes a pull request that a room opened, has a fresh verifier prove it on the running product, runs a gate written in code and squash-merges it. This page sets it up on your own repository, from the first request to a merged PR. The examples use a project called `my-app` at `~/code/my-app`, with its `origin` at `github.com/you/my-app`.

Paths with `$MAITRE_HOME` mean `~/.maitre` unless you set that variable.

## 1. Prerequisites

**maître itself** is installed and working (see [One-step setup](guide.md#one-step-setup-works-today)), and the lounge is running. The pass runs inside the lounge process, on the PR poll (every `pr.pollMinutes`, 2 by default). With neither the login service nor `maitre lounge` running, nothing is verified or merged.

```sh
maitre doctor
```

**`gh` is logged in** to an account that can push to the repository and merge its PRs. The pass works with `github.com` repositories only. maître does not check token scopes. `gh auth login --help` names `repo`, `read:org` and `gist` as the minimum for a token, and `gh auth refresh --scopes <list>` adds what yours lacks; whether the pass would work with less was not tested. These are the calls the pass makes with your login:

- `gh pr view` (state, head, base, mergeability, checks);
- `gh api` reads: the PR's files, the base branch's rules, its branch protection and its check runs;
- a `gh api graphql` query for the review threads;
- `gh pr merge --squash --match-head-commit`.

Test the login and the two reads that depend on your permissions:

```sh
gh auth status
gh api repos/you/my-app/rules/branches/main
gh api repos/you/my-app/branches/main/protection/required_status_checks
```

A "Not Found" from the last command is fine: maître reads it as "no required checks". Any other error there, when the rules name no required check, keeps the gate waiting.

The login service does not read your shell profile, so a `GH_TOKEN` exported only there does not reach the pass. `gh auth login` stores a login the service can use. `git fetch` on the clone must also work without a prompt: maître runs it with terminal prompts off and SSH in batch mode.

**Claude Code can run Opus** without a terminal. The verifier is `claude -p --model opus --effort high`, started by the lounge with its login. An account without Opus access, or at its usage limit, gives BLOCKED verdicts.

**The repository is cloned under a configured root,** at most two folders down, with an `origin` remote:

```sh
git clone git@github.com:you/my-app.git ~/code/my-app
maitre index --root ~/code
maitre projects                # name, base branch, path
```

The project's name is the folder's name (`<parent>-<folder>`, for example `work-my-app`, when two folders share it). With several indexed clones of one `origin`, verification uses the one whose project has a `pass` entry; when none or more than one does, it stops with an error that names them. `exclude` in `config.json` leaves a clone out of the index.

**The default branch** is the base: rooms branch from it, and the gate waits on any PR that targets another one. maître takes it from `projects.<name>.base`, else from the clone's `origin/HEAD`, else `main`. If `origin/HEAD` is missing or old, run `git remote set-head origin --auto` in the clone, then `maitre index` again.

**Squash merging is enabled** on GitHub. It is the only merge method the pass uses.

**CI runs on pull requests.** The gate reads checks like this:

- Every check on the PR, required or not, must be completed with success, neutral or skipped.
- Every required check must be present. Required check names come from the base branch's rules, else from its classic branch protection.
- A PR with no checks at all, in a branch with no required checks, never passes. A project without CI never merges through the pass.
- The check runs at the tip of the base branch must be passing too. A red or still running base makes every PR wait, including a failed scheduled or deploy job on that commit.

The gate does not look at review approvals. If your branch protection requires one, GitHub refuses the merge and the job is held (see [Troubleshooting](#6-troubleshooting)).

## 2. Register the project and configure the pass

`maitre index` registered the project. Its pass settings go in `$MAITRE_HOME/config.json`, under `projects.<name>`. Add them to the file you already have; do not replace it.

### Per-project keys

| Key under `projects.<name>` | Default | What it changes |
|---|---|---|
| `pass.enabled` | `false` | The pass takes the PRs of this project's rooms and your own open PRs. |
| `pass.autoMerge` | `false` | `false` is shadow mode: everything up to the merge, then the job goes to `ready` and you get a "would merge" notification. `true` squash-merges. |
| `pass.skill` | none | The verify skill, relative to the repository root. Verification does not run without it. |
| `pass.verifyMinutes` | `30` | Time limit of one verification. Past it the verdict is BLOCKED. |
| `pass.maxRounds` | `2` | How many ISSUES verdicts go back to the room. The next one holds the job. |
| `pass.holdPaths` | `[]` | Globs of files that need you. A PR that touches one is held after its PASS. |
| `pass.cleanup` | none | A shell command run in the verifier's worktree when a run ends, with the run folder added as its last argument. 5-minute limit; a failure is only a warning. |
| `pass.env` | none | Variables added to the verifier's environment (strings only). A `PATH` here replaces the whole `PATH`. |
| `base` | `origin/HEAD`, else `main` | The base branch. Run `maitre index` after changing it. |
| `branchPrefix` | `maitre/` | Prefix of the room branches. Run `maitre index` after changing it. |
| `correct.skipBots` | `false` | `maitre correct` ignores review comments from `[bot]` logins. |
| `theme` | automatic | The lounge floor's theme; nothing to do with the pass. |

In `holdPaths`, `*` stays inside one folder level, `**` spans any number, a trailing `/` means the folder and everything in it, a leading `/` is ignored, and case matters. Globs match from the repository root: `migrations/` does not match `api/migrations/`, and `**/migrations/` matches at any depth. These are always held, whatever you configure: `**/.claude/**`, `**/CLAUDE.md`, `**/CLAUDE.local.md`, `**/AGENTS.md` and the root `.mcp.json`. Add your own verification scripts, workflows and migrations.

### Keys that apply to every project

| Top-level key | Default | What it changes |
|---|---|---|
| `pass.verifiers` | `1` | Verifications that run at once, across projects. |
| `pass.tellMinutes` | `30` | How long maître keeps trying to hand ISSUES to a busy room before it holds the job. |
| `pass.gateWaitMinutes` | `60` | After this long waiting on CI or another gate condition, you get one notification. The job is not held. |
| `pass.minFreeGb` | `15` | Free space needed on the disk of `$MAITRE_HOME` to start a verification. |
| `pr.pollMinutes` | `2` | How often the lounge reads the PRs and runs the pass. |
| `pr.autoWake` | `false` | `true` sends a room one line when a check fails or a review arrives on its PR. |

The [guide's configuration table](guide.md#configuration) has the other keys (`roots`, `capacity`, `janitor`, `seat` and so on).

The pass reads its settings again on every poll, so a change needs no restart. A wrong value of `enabled`, `autoMerge`, `maxRounds`, `holdPaths` or a top-level key gives a warning in the lounge log and the default. A wrong `skill`, `verifyMinutes`, `cleanup` or `env` is ignored without a warning.

### First week: shadow mode

```json
{
  "roots": ["/home/you/code"],
  "pr": { "autoWake": true },
  "pass": { "verifiers": 1 },
  "projects": {
    "my-app": {
      "base": "main",
      "pass": {
        "enabled": true,
        "autoMerge": false,
        "skill": ".claude/skills/verify-my-app/SKILL.md",
        "verifyMinutes": 30,
        "maxRounds": 2,
        "holdPaths": [".github/", "migrations/", "deploy/"]
      }
    }
  }
}
```

Write the verify skill (step 3) and get it onto the base branch before you set `enabled` to `true`.

In shadow mode, read each `ready` PR and its verdict, then merge it yourself. Check whether you agree with the PASS and with the issues the verifier raised, and improve the skill where you do not. When you do agree, set `autoMerge` to `true`.

Jobs already at `ready` do not merge when you turn `autoMerge` on. Merge them by hand, or send each back to the gate:

```sh
maitre pass hold https://github.com/you/my-app/pull/12
maitre pass release https://github.com/you/my-app/pull/12
```

Check what is in force:

```sh
maitre pass status
```

It lists the open jobs, then one line per project with a pass config: `my-app: enabled on, autoMerge off, verifiers 1`.

## 3. Write the verify skill

The skill is a file in your repository, usually `.claude/skills/verify-my-app/SKILL.md`, that tells the verifier how to run your product and look at it. maître already tells the verifier what to judge and how to answer; the skill holds only what is specific to your repository.

**Merge it by hand first.** It sits under `.claude/`, so a PR that adds or changes it is held. The verifier reads it from the PR's head: a branch cut before the skill landed fails with "does not contain the verify skill" until it is rebased.

### What the verifier receives

A headless `claude -p` session on Opus, in a fresh detached worktree of the PR's head under `$MAITRE_HOME/worktrees/my-app/.pass/`. Its prompt has:

- the PR URL, base branch, head SHA and changed files;
- the request: the brief of the room that owns the branch, or the PR's title and body when there is none;
- the PR's done check, from a `Done check: …` line or a "Done check" section of the PR body;
- the path of your skill;
- the run folder, where evidence goes;
- the verdict format.

It starts from the lounge's environment, which under the login service is not your shell's; put what is missing in `pass.env`. It also has `MAITRE_VERIFY_RUN` (the run folder) and `MAITRE_HOME` (`<run folder>/home`). It loads the repository's Claude Code settings and skills. `git push`, `commit`, `checkout`, `switch`, `reset`, writing `gh pr` and `gh api` commands and `gh issue` are denied. That is a list of command patterns, not a sandbox: the session runs as you, with your credentials. Give it test data and test accounts only.

The worktree is a clean checkout: no `node_modules`, no build output, no `.env`. The skill must create all of that.

### What it must do

1. **Build** from the lockfile.
2. **Start** the product on a free port, with throwaway data.
3. **Exercise** what the change claims, then try to break it.
4. **Collect evidence** in the run folder: command output, logs, screenshots, videos.
5. **Stop** what it started. On Linux maître also stops processes that still carry the run's `MAITRE_VERIFY_RUN`; containers and other services outside that process tree need `pass.cleanup`.

### The verdict

The verifier's final answer is one JSON object. maître puts this shape in the prompt, so the skill does not need to repeat it:

```json
{
  "verdict": "PASS",
  "sha": "<the full head SHA>",
  "doneCheck": "GET /orders returns a total for each order",
  "checks": [{ "name": "orders", "command": "curl -sS localhost:4100/orders", "exit": 0, "summary": "each order has a total" }],
  "evidence": [{ "path": "orders.txt", "kind": "output", "shows": "the response with the totals" }],
  "issues": []
}
```

| `verdict` | Meaning | What happens |
|---|---|---|
| `PASS` | The change does what was asked. | The gate runs. |
| `ISSUES` | It does not. Each issue has `what`, `where` and `repro`. | The room gets the issues, fixes and pushes. |
| `BLOCKED` | The verifier could not tell. | The job is held for you. |

`kind` is `screenshot`, `video`, `log` or `output`. maître turns the answer into BLOCKED when the `sha` is not the head, an evidence file is missing or outside the run folder, a PASS has no check or no evidence, the JSON does not parse, or the worktree has changes to tracked files after the run.

### A minimal template

````markdown
---
name: verify-my-app
description: For a maitre pass run with a run folder - prove a my-app pull request on the running product and save the evidence there.
disable-model-invocation: true
---

# Verify a my-app pull request

You are in a detached checkout of the PR's head. The run folder is `$MAITRE_VERIFY_RUN`.
Every file you make goes there. Do not change tracked files.

## Build
    npm ci --no-audit --no-fund
    npm run build

## Start
Pick a free port. Use a throwaway database in the run folder, never a shared or production one.
    PORT=<port> DATABASE_URL=sqlite:$MAITRE_VERIFY_RUN/db.sqlite npm start > $MAITRE_VERIFY_RUN/server.log 2>&1 &
Wait until `curl -sf localhost:<port>/health` answers. If it never does, the verdict is BLOCKED with the log.

## Exercise
Call the endpoints or open the pages the diff reaches. For each, save the request and the response:
    curl -sSi localhost:<port>/orders > $MAITRE_VERIFY_RUN/orders.txt
Then try bad input, an empty state and the paths next to the change.

## Verdict
- PASS only after you saw the behavior on the running product. Tests alone are not enough.
- ISSUES with what is wrong, where, and the steps to see it again.
- BLOCKED when the product did not build or start, or something you need is missing.

## Finish
Stop the server. Plan to end well before the time limit.
````

Replace the commands with your own. [`verify-maitre`](../.claude/skills/verify-maitre/SKILL.md) is a longer real example.

Try it on one open PR before you enable the pass. `pass.skill` must already be set; `enabled` can stay `false`:

```sh
maitre pass verify https://github.com/you/my-app/pull/12
```

It prints the verdict, the checks, the denied tool calls and the evidence folder, and merges nothing. Exit codes: 0 PASS, 1 ISSUES, 2 BLOCKED, 3 error.

### Mistakes that make verdicts useless

- **Only running the unit tests.** CI already does. The verifier is there to look at the running product.
- **A long full test suite.** It spends the time limit, and a timeout is BLOCKED whatever was already proved.
- **Missing setup steps.** Anything that exists only in your clone (an `.env`, a built package, a seeded database) is not in the worktree.
- **Writing in the checkout.** A lockfile rewritten by `npm install` or a regenerated snapshot is a tracked change, so BLOCKED.
- **Evidence in `/tmp` or the worktree.** It must be inside the run folder.
- **Fixed ports and shared services,** which collide with your own dev server, or with another verification when `pass.verifiers` is above 1.
- **No rule for what counts as a failure,** so a server that did not start can end in a PASS based on reading the code.
- **Real credentials or production data.** Evidence files stay on disk.

## 4. The life of a job

The pass makes a job for the open PR of each code room of an enabled project, when the PR comes from the room's branch. It also makes one for each open PR that the `gh` user opened against the project's base since 2026-12-09, on any branch (`gh pr list --author @me` on each poll). Such a PR belongs to the open room on its branch, if there is one, and otherwise has no room: ISSUES then hold the job and ring instead of going back to a room, and a merge by the pass rings too. A PR of another author, or one of yours opened before 2026-12-09, gets no job; check those with `maitre pass verify`.

| State | Meaning | What moves it |
|---|---|---|
| `queued` | Waiting for a verifier. | A free slot and enough disk. |
| `verifying` | The verifier is running; or it passed and the gate is waiting. | The verdict, then the gate. |
| `issues` | The room has the issues, or maître is still trying to deliver them. | A new push. |
| `ready` | Shadow mode: it would merge. | You merge it, or a new push. |
| `merging` | The squash merge is in flight. | GitHub's answer. |
| `merged` | Done, whether the pass or you merged it. | Nothing. |
| `held` | Needs you. | `maitre pass release`, a new push (see below), or you merge or close the PR. |
| `closed` | The PR was closed without a merge. | Nothing. |

A new push cancels the running verification and sends the job back to `queued`: a verdict counts only for the SHA it was given on.

### Rounds

Each ISSUES verdict adds a round. maître wakes the room if needed and sends one line with the issues and the evidence folder. With `maxRounds` at 2, the room gets two chances to fix. A third ISSUES holds the job with `ISSUES after 2 rounds`: read the evidence and decide whether the request, the skill or the code is wrong.

### What holds, and what only waits

These **hold** the job:

- a BLOCKED verdict, or a verification that could not run;
- rounds used up, or ISSUES that could not be delivered to the room;
- a changed file on a hold path;
- a failed merge;
- `maitre pass hold`;
- the project missing from the index, `pass.enabled` turned off before the gate, or the gate failing three polls in a row;
- a PR from a `maitre correct` room, which is always yours to merge.

These only **wait**, and the gate reads them again on every poll: red, running or missing checks, a red base branch, an unresolved review thread, a draft PR, another base branch, merge conflicts and GitHub read errors. After `pass.gateWaitMinutes` you get one notification. **A red CI does not hold a PR.** With `pr.autoWake` on, the room hears about its failing check and can fix it. On a conflict, the pass asks the room to rebase.

A new push sends a job the pass held back to `queued`, with its round count kept. A job you held with `maitre pass hold` stays held.

### Releasing or merging a held PR

```sh
maitre pass release https://github.com/you/my-app/pull/12
```

Release resets the rounds. With a PASS on the current head the job goes straight to the gate; otherwise it is verified again.

Release does not lift the cause. A PR on a hold path is held again, so review it and merge it yourself:

```sh
gh pr merge https://github.com/you/my-app/pull/12 --squash
```

The next poll marks the job `merged`. `maitre pass release` refuses a PR from a `maitre correct` room.

### Inspect, retry, stop

```sh
maitre pass status                  # open jobs: project, PR, state, round, short SHA, hold reason
maitre pass hold <pr-url>           # stop: no verification or merge until released
maitre pass release <pr-url>        # retry or resume a held job
maitre pass verify <pr-url>         # one verification by hand; writes no job
```

- **Retry a BLOCKED job:** fix the cause, then `maitre pass release`.
- **Verify the same code again after a PASS:** push a new commit. `release` would reuse the PASS.
- **Stop a running verification:** `maitre pass hold`; the next poll cancels it. A `merging` job cannot be held.
- **Stop everything:** set `autoMerge` to `false` to stop merges, or `enabled` to `false` to stop new verifications. Turning `enabled` off also holds each job whose PASS reaches the gate (`enabled: pass is disabled`); release those after you turn it on again.

| What | Where |
|---|---|
| Job record | `$MAITRE_HOME/state/pass/<project>/<n>.json` |
| State changes, one JSON line each | `$MAITRE_HOME/state/pass.log` |
| Verdict and evidence | `$MAITRE_HOME/state/pass/evidence/<project>/<n>/<sha7>/verdict.json` |
| Run folder, kept on BLOCKED or error | `$MAITRE_HOME/state/pass/runs/<project>/<n>-<sha7>/` |
| Verifier's worktree, kept on BLOCKED | `$MAITRE_HOME/worktrees/<project>/.pass/<n>-<sha7>/` |
| Lounge log (warnings, read errors) | `journalctl --user -u maitre` for the Linux service, else `$MAITRE_HOME/serve.log` or the terminal running `maitre lounge` |

Notifications for `ready` and `held` come through your desktop, once per SHA and reason.

## 5. Feed the pipeline with many tasks

You can ask the reception, one request at a time. For a batch, write one brief per task and open the rooms yourself:

```sh
maitre room open orders-total --project my-app --model sonnet --task change --brief-file briefs/orders-total.md
maitre room list
```

`--task` is `simple`, `explore`, `change`, `build` or `decide`, recorded for `maitre stats`; `--model` picks the model. The room gets its own worktree and a `maitre/orders-total` branch cut from the base.

In a project that never had a room, open one first and answer Claude Code's folder-trust question; rooms opened together before that each stop on it.

**Rooms opened by hand skip the doorman.** They start at once, even past `capacity` (6 by default), so open them in batches your machine can run. Verifications queue behind `pass.verifiers`.

### A good brief

The verifier judges the PR against this text, so say what done looks like.

```markdown
Add a `total` field to each order returned by GET /orders in my-app.

Scope: the api package only. Do not change the database schema or the web package.
Files: api/src/orders.ts and its test.
Done when: every order in the response has `total`, the sum of price times quantity; an order with no items has 0.
Run: npm test -w api
Then: commit, push this branch and open a pull request against main, not a draft,
with a line "Done check: <how to see it working>" in its body. Do not merge it.
```

The brief is saved when the room opens. Later messages with `maitre room send` are not part of it, so put a change of scope in the PR body too.

### Keep rooms off each other's files

maître does not check for overlap. Before opening a batch:

- name the files or package of each brief, and run tasks that share one in sequence;
- keep lockfiles, schema migrations and generated files to one room at a time;
- merge a refactor before opening the rooms that build on it.

When two PRs do collide, the second one waits at the gate and its room is asked to rebase. The new head is verified again.

### How rooms close

When the lounge sees the PR merged, the room celebrates for `pr.danceMinutes` (3), then the janitor writes its minutes, closes the tab and removes the worktree. The branch stays. A room with uncommitted or unpushed work goes to the couch instead, with the reasons in `maitre room list`.

```sh
maitre janitor --dry-run       # what it would close, and why not
maitre room close orders-total # close by hand; keeps the worktree
```

## 6. Troubleshooting

Start with `maitre pass status`, then the lounge log and the evidence folder.

| Symptom | Cause and fix |
|---|---|
| A PR never gets a job | The lounge is not running, `pass.enabled` is not `true`, or the PR did not come from a room's branch. A room finds its PR from a link it printed or, at most every 15 minutes, by branch. |
| Jobs stay `queued` | All verifier slots are busy, or the disk has less than `pass.minFreeGb` free (you get one notification). |
| `BLOCKED: the verifier timed out after 30 minutes` | Make the skill cheaper (targeted checks, no full suite) or raise `verifyMinutes`. Then `maitre pass release`. |
| `the verifier failed: no verify skill for …` | Set `projects.<name>.pass.skill`, with the name `maitre projects` shows. Release. |
| `… does not contain the verify skill …` | Rebase the PR onto the base branch. |
| `no indexed project has origin …` | Run `maitre index --root <dir>`. |
| `more than one indexed clone …` | The pass picks the clone whose project has a `pass` entry when exactly one does. Otherwise list the clones you do not use in `exclude` in `config.json` and run `maitre index`. |
| `BLOCKED: the worktree has tracked changes after the run` | The skill or the build rewrote a tracked file. Use `npm ci` or your tool's equivalent, and write elsewhere. |
| Other BLOCKED | Read `verdict.json` (`reason`, `denials`) and the run folder. A usage limit or an expired `claude` login shows up here. |
| Gate waiting: `checks: no checks ran` | No CI ran on the PR. Make a workflow run on `pull_request` and check that Actions is enabled. |
| Gate waiting: `required missing: …` | A required check never reported, often a path filter that skips the workflow or a renamed job. |
| Gate waiting: `main is not green: …` | Fix or re-run the failing check on the base branch. |
| `could not read <pr-url>` in the log, or `read: …` in a notification | Run `gh auth status`. If your login exists only as a variable in your shell, run `gh auth login` and restart the service: `systemctl --user restart maitre`. |
| `the merge failed: …` | Branch protection refused it (a required review, for example), or squash merging is off. Fix that, or approve the PR, then release. You can also merge by hand. |
| `ISSUES, and could not tell <room>: …` | Open the room's tab, clear its input box or answer its question, then release. A closed room cannot be told: fix the PR yourself or push to its branch. |
| A new room sits still | Claude Code's folder-trust question. maître never answers it for a project: use **Trust this folder** in the room's lounge panel, or answer in its tab. It comes once per project. |
