# M5b2 · The Owner's Table, and History as Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner override the routing table from `config.json`, show the table in force in `maitre stats`, and import the owner's own Claude Code sessions into a separate `state/history.jsonl` that `maitre stats` shows apart, as context only.

**Architecture:**
- **The table.** A new leaf module, `src/routing-table.ts`, merges `config/routing.json` with `config.json`'s `routing.models` (pure `effectiveTable`). It also holds the loader, which reads `config.json` fail-soft. The router resolves the table once per route, and `maitre room open` uses it for `tableModel`. A queued request keeps its stored model.
- **The record files.** M5b1's appender and reader move into `src/jsonl-file.ts`, parameterized by file, caps, names and parser. `outcomes.jsonl` keeps its behaviour and its texts through thin wrappers.
- **The history.**
  - `src/transcripts.ts` finds transcripts and streams one file's lines, bounded and private.
  - `src/history.ts` holds the pure parts: the session summary, the project match, the kind, the PR pick, the line, its parser and join, and the reader.
  - `src/history-import.ts` runs `maitre history import`: counts, confirmation, gh and classification in a pool of 4, salt and HMAC, appends, re-runs and the `OPEN` follow-up.
  - Classification reuses the router's prompt and call, with an import-only argument list.
- **Stats.** `src/stats.ts` prints the table first, then the three M5b1 sections, then "Outside maître (your picks)" from `history.jsonl`, computed by the same cell code with the room-only columns left as `-`.

**Tech Stack:** TypeScript (Node ≥20, strict, `node:test`), zero runtime dependencies, `claude -p` (Haiku), `gh`.

**Spec:** `docs/superpowers/specs/2026-11-30-m5b2-design.md`, approved by the owner on 30-11-2026, including "Calls made after the builder check". It is local and gitignored. Build all of it. The suggestion rules are M5b3 and out of scope.

**Baseline** (`feat/m5b2-table` at `e83d70d`, one `npm test` run): 1644 tests, 1640 pass, 2 fail, 2 skipped.
- The skipped tests are the hook wall-time check (`MAITRE_PERF`) and the forbidden-word check (`MAITRE_FORBIDDEN_WORDS`).
- The two failures are timing flakes under full-suite load, and both pass when rerun alone:
  - `test/room-open.test.ts:470`, "an empty box on a working Claude without maître's own Enter…": the test read the fake herdr state file mid-write;
  - `test/wake.test.ts:681`, "a resume whose command ended before Claude started…": `before the deadline`.
- Treat a failure of either one as a flake only if it passes when rerun alone.
- `node_modules` in the worktree works.

## Global Constraints

- The repo is public: no employer name, work email or personal paths in code, docs, fixtures or tests.
- A forbidden-word check runs at test time via `MAITRE_FORBIDDEN_WORDS` (test/lounge/assets.test.mjs), and the word list is never written into the repo.
- Commits use the repo-local identity (configured) and end with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never touch the real `~/.maitre`, the live service on port 8737, the herdr session `maitre`, or `~/.claude*`. Tests use temp homes.
  - Exception 1, Task 4 Step 1: a read-only look at the keys and marker values of a few real transcripts. It never prints or copies message contents.
  - Exception 2, Task 8 test 8: a read-only check of the real home's `.maitre` for the e2e's own room paths (existence) and folder mtimes, as `test/record-e2e.test.ts` does. It never lists or reads contents.
- Code comments only when essential.
- Technical artifacts in English.
- `npm run assets` must leave the tree clean.
- Node ≥ 20, strict TypeScript, zero runtime dependencies, `node:test`. Branch `feat/m5b2-table`. Conventional Commits.
- **Pure functions** for the table merge, reading one transcript into a session summary, picking a session's PR, the history line and the stats section. Tests pass the table and the files as arguments.
- **`buildRouterPrompt` and the router's call are unchanged.** `routerArgs` is unchanged. The override changes only which model a type maps to.
- **No code path writes `config/routing.json` or `config.json`.**
- **`history.jsonl` is read only by its stats section and by the importer's skip set.** Nothing in it changes a route.
- **The table read adds no new way to fail.**
  - A missing `routing` section is silent.
  - A malformed `config.json`, or a wrong-shaped section, gives one warning and the shipped table.
  - An unknown type or model is ignored with a warning.
- **The import never writes under the Claude config dir.** It stores no prompt text, transcript text, branch, PR URL or raw session id.
- **Isolation in every test and the e2e:**
  - tests never read the real `~/.claude`; fixtures are synthetic transcripts generated at test time in temp dirs;
  - the importer is pointed at them by an absolute `CLAUDE_CONFIG_DIR`;
  - fake `claude` and fake `gh` sit first on `PATH`, with `HOME` set to a temp dir;
  - `DISABLE_AUTOUPDATER=1` is set in any env that could start a Claude Code;
  - `herdrSandbox()` sets neither `HOME` nor `CLAUDE_CONFIG_DIR`, so each new test sets both.
- **Fixture `cwd`s are synthetic absolute strings** such as `/code/shop`, never real dirs: every temp dir is under `os.tmpdir()`, which the importer skips. Only the test for that skip uses a tmpdir path.

## Settled builder choices (spec "Left to the builder")

- **Where the code lives:**
  - `src/routing-table.ts`: a leaf module that imports only `config.ts`, `task-types.ts` and `text.ts`, so `stats.ts` doesn't pull in the router's import graph;
  - `src/jsonl-file.ts`;
  - `src/transcripts.ts`;
  - `src/history.ts`, the pure parts plus `historyFile` and `readHistory`;
  - `src/history-import.ts`.
- **Constants.** `HISTORY` in `src/history.ts`:

  | Constant | Value |
  |---|---|
  | `days` | 90 |
  | `quietMs` | 6 h |
  | `followMs` | `OUTCOMES.followMs` (14 days) |
  | `maxLineBytes` | 1 MiB |
  | `maxFileBytes` | 256 MiB |
  | `promptChars` | 6000 (the router's own request cap) |
  | `urlsKept` | 50 |
  | `maxPrChecks` | 10 |
  | `pool` | 4 |
  | `rotateBytes` | 1 MiB |
  | `readCapBytes` | 1.5 MiB |
  | `readLineBytes` | 2048 |
  | `writeLineBytes` | 1024 |
  | `projectChars` | 100 |

- **Classification timeout:** the router's own, `ROUTER_TIMEOUT_MS` (60 s), overridden by `MAITRE_ROUTER_TIMEOUT_MS` as for a route.
- **The table lines in `maitre stats`:** exact copy in Task 2.
- **"Real user prompt":** the starting predicate is in Task 4. It is confirmed or extended from a read-only look at real transcript shapes (keys and marker values only).
- **Timestamps:**
  - `startedAt` is the first parseable `timestamp`, else `null`;
  - `lastEventAt` is the last parseable `timestamp`, else the file's mtime, so it is always a number;
  - the 6-hour quiet period and the 14-day follow-up both use `lastEventAt`;
  - `--days` selects files by mtime, and stats selects sessions by `lastEventAt`.
- **`kind`:** `code` with a project and a branch that is not a base branch; the base branches are `main`, `master`, `dev`, `develop` and `HEAD` (a detached checkout). This is a controller ruling that extends the spec's `main` / `master` / `dev`. The project's own `base` is not consulted.
- **The salt:**
  - It is made only by an import that is about to classify: `--dry-run` and a declined confirmation never make it.
  - A missing salt while `history.jsonl` or its `.1` has lines stops the import with an error. New hashes would import every session a second time.
- **Confirmation:**
  - The prompt is `import them? [y/N] ` on stdout. `y` or `yes`, in any case and trimmed, is a yes.
  - Anything else, or EOF, prints `nothing imported` and exits 0. A stdin that is not a TTY is read like any other.
  - With nothing to classify there is no question. `OPEN` follow-ups cost no Haiku call and run without asking.
- **Two imports at once aren't locked against.** `file-lock.ts` is synchronous only. The join keeps one line per session (the last one), so the cost is a duplicate call, never a double count.
- **Override warnings in the lounge path:** `handleReception` drops a route's `warning` today, and that is kept. The warnings show in `maitre route` and in `maitre stats`, which is where the owner reads the table.
- **Unknown keys under `routing`** (for example `learn`, for M5b3) are silent.

## Review Focus

1. **A transcript URL that names no PR the owner can see.** This covers an example URL pasted from a test or doc, a deleted repo, or a repo the owner has no access to.
   - The session still imports: that URL is dropped from the pick.
   - Only a strict `https://github.com/<owner>/<repo>/pull/<n>` string ever reaches `gh`'s argv.
   - Pinned in Task 4 (the strict URLs) and Task 5 (the gone URL).
2. **The salt goes missing while `history.jsonl` has lines** (deleted by hand, or a backup restored without it). The import stops with an error and imports nothing twice. Pinned in Task 6.
3. **No `--yes`, and stdin is EOF, empty or not a TTY** (cron, a pipe). Nothing is classified or written, it prints `nothing imported`, and it exits 0. Pinned in Task 6.
4. **Path prefixes on a segment boundary.**
   - `/code/webshop` is not under `/code/web`.
   - The longest project path wins when projects nest.
   - A `cwd` of `/mx` is not under a maître home of `/m`.
   - Pinned in Task 4.
5. **`maitre stats` with `config/routing.json` unreadable, or `config.json` malformed:** it still prints every section and exits 0.
   - Pinned in Task 2: a malformed `config.json` through the CLI, and a throwing loader through `tableLines`.
   - `ROUTING_FILE` is fixed to the clone, so a test can't make it unreadable through the CLI.

## Spec-vs-code gaps (the code wins)

- **The table's pieces are private to `router.ts`:** `MODELS`, `DEFAULT_MODEL`, `ROUTING_FILE` and `loadModelMap`. They move to `src/routing-table.ts`, and `router.ts` re-exports `modelFor` and `RouteModel`.
- **`maitre route` doesn't read `config.json` today**, as far as its path goes (index, open rooms, queue, minutes). `recentMinutes` swallows a `settings()` throw, so a malformed `config.json` doesn't stop a route; only `admit` (dispatch) throws. The table's `config.json` read must be a caught raw read, and Task 1 pins it.
- **`parseRoute` takes its options positionally** (`raw, projects, openRooms, taken, hasClosedMinutes`). The table is a sixth optional parameter.
- **Classification can't reuse the route path as it is.**
  - `callClaude` is private and hard-wired to `routerArgs`, so it gains an `args` parameter.
  - `parseRoute` rejects a reply without `room`, `hasCode` or `confidence`, so the envelope handling is extracted (`routerBody`) and a `parseTaskType` uses it.
- **"The same `gh` runner as the PR watcher" is an inline closure in `prTick`.** It is exported as `ghRunner(env)`, and `limiter` is exported for the pool. The importer has no worktree, so its `gh` calls run in `os.tmpdir()`.
- **The spec's "a failed `gh` call … is retried" would retry forever a session whose transcript names a PR that can't be resolved.** This is a design call:
  - a `gh` error whose message matches `/Could not resolve to a (Repository|PullRequest)/i` (the real texts are in the two external facts below) drops that URL from the pick;
  - every other `gh` failure (missing, timeout, auth, network) leaves the session for the next run, as the spec says;
  - `gh` runs before classification, so a session left for the next run costs no Haiku call.
- **`projectsDir` is private to `minutes.ts`.** It moves to `src/transcripts.ts` as `claudeProjectsDir`, with the same rule: an absolute `CLAUDE_CONFIG_DIR`, else `$HOME/.claude`.
- **`readOutcomes` fuses the read and the join, and `readTail` is private.** Existing tests pin the texts `/outcome line over 2 KB/` and a one-line `warning` for a FIFO or symlink. The generic file module takes names so these texts stay.
- **Existing tests that change:**
  - In `test/stats.test.ts`, `the first run prints the header and none` asserts exact stdout (`EMPTY`, `slice(0, 6)`, `lines[6]`, `lines.length === 9`, `lines[7]`, `lines[8]`, `lines[0]`). It gains the table block in Task 2 and the history lines in Task 7.
  - `maitre stats leaves config/routing.json and config.json byte-identical` hashes `$MAITRE_HOME/config/routing.json`, which nothing reads. In Task 2 it also hashes the clone's own `config/routing.json`.
  - In `test/record-e2e.test.ts`, test 7 reads `section('Origin unknown')` to the end of stdout and sums the third column of every line. The history lines Task 7 appends would break it, so Task 7 bounds that section at the first line starting with `history:`.
- **`kind` and two branch names the spec doesn't cover (ruled).** A detached checkout records `gitBranch` `HEAD`, and many repos use `develop` as their base. The controller ruled both are base branches, so a session on either is `scratch`. The project's `base` field is not read: the five names are fixed.
- **Two external facts, both checked against the real tools:**
  - the real `claude -p` accepts `--no-session-persistence` (verified; the fake only logs the argument);
  - the real `gh pr view` fails with `GraphQL: Could not resolve to a PullRequest with the number of <n>. (repository.pullRequest)` for a PR that doesn't exist, and `GraphQL: Could not resolve to a Repository with the name '<owner>/<repo>'. (repository)` for a repo that is gone or not visible. `GONE` matches both, and the fake `gh` and the tests use these exact texts.
- **The fakes need two additions (Task 8):**
  - `fake-claude-router.mjs` answers every call the same, so it gets per-prompt replies;
  - `fake-gh.mjs` has no not-found text like `gh`'s, so it gets a `gone` list.
- **The docs call M5b2 "Suggestions":**
  - README lines 24, 54, 249, 333, 477, 501 and 532;
  - `docs/design.md` lines 192 and 482.

  They are renamed in Task 9, and the suggestions become M5b3.

---

### Task 1: The table override, and where it is used

**Files:**
- Create: `src/routing-table.ts`, `test/routing-table.test.ts`
- Modify: `src/router.ts`:
  - drop `MODELS`, `DEFAULT_MODEL`, `ROUTING_FILE` and `loadModelMap`;
  - re-export `modelFor` and `RouteModel`;
  - `parseRoute` gains a sixth parameter;
  - `routeDetailed` resolves the table.
- Modify: `src/cli.ts`, where `room open` computes `tableModel`.
- Test: `test/router.test.ts`, `test/room-open.test.ts`, `test/doorman.test.ts`

**Interfaces:**
- Produces (in `src/routing-table.ts`):
  - `type RouteModel = 'haiku' | 'sonnet' | 'opus'`;
  - `const MODELS: readonly RouteModel[]`;
  - `const DEFAULT_MODEL: RouteModel` (`'sonnet'`);
  - `const ROUTING_FILE: string`, the same path as today, which resolves from `dist/src/`;
  - `type ModelTable = Record<TaskType, RouteModel>`;
  - `interface EffectiveTable { table: ModelTable; sources: Record<TaskType, 'file' | 'override'>; warnings: string[] }`;
  - `effectiveTable(file: unknown, config: unknown): EffectiveTable`. It is pure. `config` is the whole parsed `config.json`. It throws when `file` isn't an object, as `loadModelMap` does today.
  - `loadTable(env?: NodeJS.ProcessEnv): EffectiveTable`. It reads `ROUTING_FILE` with `readJson`, which throws as today. It reads `configPath(env)` with `readJson` inside a try/catch: a throw gives the "unreadable" warning, and `undefined` is treated like a missing section.
  - `modelFor(taskType: string, table?: ModelTable): RouteModel`. Without a table it keeps today's behaviour: the shipped file only, with `DEFAULT_MODEL` for an unknown type or model.
- Produces (in `src/router.ts`):
  - `parseRoute(raw, projects, openRooms, taken = [], hasClosedMinutes = () => false, table?: ModelTable): Route`, whose `model` is `modelFor(type, table)`.
  - `routeDetailed`:
    - calls `loadTable(env)` once, before the Haiku call;
    - passes `.table` to `parseRoute`;
    - returns `warning` as the table's warnings, then the open-rooms warning, joined with `'; '`.

**Exact warning copy.** `<key>` is `Array.from(safeLine(key)).slice(0, 40).join('')`.
- `config: config.json is unreadable; the routing override is ignored`
- `config: routing must be an object; the routing override is ignored`
- `config: routing.models must be an object; the routing override is ignored`
- `config: routing.models.<key> is not a task type; ignoring it`
- `config: routing.models.<key> must be haiku, sonnet or opus; ignoring it`

**Merge rules:**
- **The file's table:** for each of `TASK_TYPES`, the file's value when it is in `MODELS`, else `DEFAULT_MODEL`. The source is `'file'`.
- **When the section counts:** `routing` is read only when `config` is an object. When it is absent, the merge is silent. When `routing` is present and not an object, the first warning applies.
- **`routing.models`:** absent is silent. Present and not an object, it gives the second warning.
- **The entries:** read with `Object.entries`, so a `__proto__` key is data. Each entry is ignored with its own warning, or applied with source `'override'`.

- [ ] **Step 1: Write the failing tests** in `test/routing-table.test.ts`. `SHIPPED` is the parsed `config/routing.json`.
  - `no routing section is the file's table, silent`: for config `{roots: []}`, `undefined`, `[]` and `null`, `table` deepEquals `SHIPPED`, every source is `'file'`, and `warnings` is `[]`.
  - `a valid override wins entry by entry`:
    - `{routing: {models: {change: 'opus'}}}` gives `table.change === 'opus'` and `sources.change === 'override'`;
    - every other entry keeps `'file'`;
    - there are no warnings.
  - `an unknown type or model is ignored with one warning each`:
    - input: `{routing: {models: {refactor: 'opus', build: 'gpt', decide: 'haiku'}}}`;
    - `decide` is `'haiku'` from the override;
    - `build` stays `'opus'` from the file;
    - `warnings` deepEquals the two exact lines for `refactor` and `build`, in that order.
  - `a wrong-shaped section gives one warning and the file's table`:
    - `routing` of `'x'`, `[]` or `null` gives the `routing must be an object` line only;
    - `routing.models` of `'x'`, `[]` or `null` gives the `routing.models must be an object` line only;
    - `{routing: {learn: true}}` is silent.
  - `a hostile or "__proto__" key is shown safely and pollutes nothing`:
    - for `JSON.parse('{"routing":{"models":{"__proto__":"opus","a\\nb${"x".repeat(100)}":"opus"}}}')`, every warning has no `\n`, and the shown key is at most 40 characters;
    - `({} as any).opus === undefined`.
  - `the file's own bad or missing entries fall back to sonnet`: file `{simple: 'gpt'}` gives `table.simple === 'sonnet'` with source `'file'`, and `table.build === 'sonnet'`.
  - `a file that is not an object throws`: `effectiveTable(undefined, {})` and `effectiveTable([], {})` throw.
  - `loadTable: no config.json is silent, a malformed one warns once`, in a temp `MAITRE_HOME`:
    - no file gives `warnings` `[]`;
    - `config.json` = `not json` gives `warnings` deepEqual `['config: config.json is unreadable; the routing override is ignored']`, and `table` deepEquals `SHIPPED`.
  - `modelFor with a table reads only the table`: with `t = {...SHIPPED, build: 'haiku'}`, `modelFor('build', t) === 'haiku'`, and `modelFor('mystery', t)` and `modelFor('__proto__', t)` are `'sonnet'`.
- [ ] **Step 2: Write the failing call-site tests.** In `test/router.test.ts`, with `$MAITRE_HOME/config.json` written by the test:
  - `parseRoute takes the model from the table it is given`: `parseRoute(JSON.stringify(NEW_ROOM), PROJECTS, [], [], undefined, {...SHIPPED, build: 'sonnet'}).model === 'sonnet'`.
  - `a route uses the override, and a malformed config.json routes on the shipped table with one warning`:
    - with `{"routing":{"models":{"build":"sonnet"}}}`, `cli(['route', '21', '--json'])` exits 0, and the JSON's `model` is `'sonnet'`, as is the stored route's;
    - with `not json`, it exits 0 with `model` `'opus'`;
    - stderr has exactly one line, matching `/^maitre: warning: config: config\.json is unreadable/`.
  - `a routed open records the override's model as tableModel`: route with the override, then `dispatchRouteDetailed`. `readRoom(name)` has `tableModel === 'sonnet'` and `model === 'sonnet'`.
  - `the router's prompt and argv are identical with and without an override`: route the same request twice, once with a `build: 'sonnet'` override. The two `claudeCalls()` argv `deepEqual`, and neither contains `--no-session-persistence`.

  In `test/room-open.test.ts`:
  - `maitre room open records the effective table's model`: with `{"routing":{"models":{"change":"opus"}}}`, `room open k --model haiku --task change` gives `readRoom('k').tableModel === 'opus'`.
  - The existing test with `modelFor('change')` stays as it is.

  In `test/doorman.test.ts`:
  - `a queued open keeps its stored model under an override`: with a `change: 'opus'` override and a queue entry routed to `haiku`, `tableModel` and `model` are both `'haiku'`.
- [ ] **Step 3: Run** `npm run build && node --test dist/test/routing-table.test.js dist/test/router.test.js dist/test/room-open.test.js dist/test/doorman.test.js`. Expected: the new tests FAIL; `routing-table` fails on the missing module.
- [ ] **Step 4: Implement** `src/routing-table.ts` and the router and CLI changes.
  - In `src/cli.ts` `room open`:
    - `tableModel` comes from `loadTable()` inside the existing try/catch (any throw gives `null`);
    - each table warning prints as `maitre: warning: <w>` on stderr, before the open.
  - `test/router.test.ts`'s `modelFor maps each task type and falls back to sonnet` must keep passing unchanged.
- [ ] **Step 5: Run** the same command. Expected: PASS. Then run `npm test`; expected: everything green apart from the two named flakes.
- [ ] **Step 6: Commit** `feat(router): a routing override in config.json`, with the trailer.

### Task 2: `maitre stats` shows the table in force

**Files:**
- Modify: `src/stats.ts` (add `formatTable`), `src/cli.ts` (stats prints it first)
- Test: `test/stats.test.ts`

**Interfaces:**
- Consumes: `EffectiveTable` and `loadTable` (Task 1).
- Produces:
  - `formatTable(t: EffectiveTable | { error: string }): string[]`, which is pure;
  - `tableLines(load: () => EffectiveTable): string[]`, which calls `load` inside a try/catch and formats either result. The CLI calls `tableLines(() => loadTable(process.env))`.

**Exact copy:**
- **A readable table:**
  - `Table in force`;
  - then, for each of `TASK_TYPES` in order, `  ${type.padEnd(7)} ${model.padEnd(6)} ${source === 'file' ? 'routing.json' : 'override'}`;
  - then `  warning: ${w}` for each warning;
  - then `  requests already queued keep the model they were routed with`.
- **An unreadable one:** `Table in force`, then `  unreadable: ${error}`. `error` is the throw's first line through `shownText(…, 200)`.

The CLI catches `loadTable()` throwing, and the stats command never fails on the table.

- [ ] **Step 1: Write the failing tests** in `test/stats.test.ts`:
  - `formatTable lists every type with its model and source, then the warnings, then the queued note`: exact `deepEqual` on a table with `change` from the override and one warning (seven lines plus one warning line).
  - `formatTable says the table is unreadable`: exact `deepEqual` for `{ error: 'cannot read x: boom' }`.
  - `tableLines never throws`: a loader throwing `new Error('cannot read x: boom\nmore')` gives the two unreadable lines, with only the first line of the message.
  - `maitre stats prints the table in force first`:
    - `config.json` holds `{"routing":{"models":{"change":"opus","refactor":"opus"}}}`;
    - the first 8 stdout lines `deepEqual` the expected block, with `change opus override` and the `refactor` warning;
    - status 0, stderr `''`.
  - `maitre stats with a malformed config.json prints the shipped table and one warning, exit 0`.
  - Modify `the first run prints the header and none`:
    - define `TABLE`, the seven-line block for the shipped table with no warnings;
    - prefix `EMPTY` with it;
    - shift every index-based assertion by `TABLE.length`.
    - (Task 7 shifts the `lines.length` and trailing indices again by the 4 history lines.)
  - Modify `maitre stats leaves config/routing.json and config.json byte-identical`:
    - also hash `join(ROOT, 'config', 'routing.json')`, the file the table is read from;
    - write a `routing` override into `config.json` first.
- [ ] **Step 2: Run** `npm run build && node --test dist/test/stats.test.js`. Expected: the new and modified tests FAIL.
- [ ] **Step 3: Implement** `formatTable` and `tableLines`, and print `tableLines`'s lines before `formatStats`'s in the `stats` branch of `src/cli.ts`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run `npm test`.
- [ ] **Step 5: Commit** `feat(stats): show the table in force`, with the trailer.

### Task 3: One bounded, private JSONL file for any record

**Files:**
- Create: `src/jsonl-file.ts`, `test/jsonl-file.test.ts`
- Modify:
  - `src/outcomes.ts`: `appendOutcomeLine` becomes a wrapper;
  - `src/outcome-read.ts`: `readOutcomes` becomes a wrapper, and `SkipReason` is re-exported.
- Test: the existing `test/outcomes.test.ts` and `test/outcome-read.test.ts`, unchanged; `test/jsonl-file.test.ts` also covers `openRegular` (a symlink and a FIFO throw, a regular file opens).

**Interfaces:**
- Produces (in `src/jsonl-file.ts`):
  - `type SkipReason = 'too long' | 'not JSON' | 'version' | 'fields'`;
  - `interface JsonlNames { line: string; file: string }`. Outcomes use `{ line: 'outcome', file: 'outcomes' }`.
  - `openRegular(path: string, flags: number, mode?: number): number`: `openSync` with `O_NOFOLLOW | O_NONBLOCK` added to `flags`, then `fstatSync().isFile()` or it closes the fd and throws `${path} is not a regular file`. `appendJsonLine`, `transcriptLines` (Task 4), `readSalt` and `ensureSalt` (Task 6) all open through it;
  - `appendJsonLine(file: string, obj: object, o: { names: JsonlNames; writeLineBytes: number; rotateBytes: number }): void` is today's `appendOutcomeLine` body. Its texts:
    - `${names.line} line over ${writeLineBytes / 1024} KB`;
    - `${file} is not a regular file`;
    - `${names.line} line not fully written`.
  - `interface JsonlRead<P> { parsed: P[]; read: number; skipped: Partial<Record<SkipReason, number>>; rotated: boolean; warning?: string }`;
  - `readJsonLines<P extends object>(file: string, parse: (text: string) => P | { skip: SkipReason }, o: { names: JsonlNames; capBytes: number }): JsonlRead<P>`. It is today's `readTail` plus loop, reading `.1` then the file, and its warning reads `${names.file} unreadable: …`.
- Kept: `appendOutcomeLine(obj, env, opts)` and `readOutcomes(env, opts)` keep their signatures, behaviour and texts. `readOutcomes` joins the parsed lines as today.

- [ ] **Step 1: Move the bodies** into `src/jsonl-file.ts` and make the two wrappers. Run `npm run build && node --test dist/test/outcomes.test.js dist/test/outcome-read.test.js dist/test/stats.test.js`. Expected: PASS, with no test edited.
- [ ] **Step 2: Write the failing tests** in `test/jsonl-file.test.ts`. They use a temp dir, a file `x.jsonl`, and names `{ line: 'x', file: 'x' }`.
  - `a second file gets its own line cap`:
    - with `writeLineBytes: 1024`, a 1100-byte object throws `/x line over 1 KB/`, and no file appears;
    - a small line lands with mode `0o600`.
  - `a second file rotates to its own .1`: with `rotateBytes: 100`, after more than 100 bytes the next append leaves `x.jsonl.1` and a one-line `x.jsonl`.
  - `a symlink or a FIFO in place of a second file is refused, never waited on` (`{ timeout: 5000 }`).
  - `readJsonLines reads .1 then the file through the given parser, counting skips`: a parser that skips lines without `ok`. `read`, `skipped` and `rotated` are as written, and the order is `.1` first.
  - `readJsonLines names the file in its warning`: a FIFO gives a `warning` matching `/^x unreadable: /` with no `\n`.
- [ ] **Step 3: Run** `node --test dist/test/jsonl-file.test.js` after a build. Expected: PASS. If a test fails, the move dropped a parameter: fix the module, not the test.
- [ ] **Step 4: Run** `npm test`. Expected: green apart from the named flakes.
- [ ] **Step 5: Commit** `refactor(outcomes): a bounded JSONL file for any record`, with the trailer.

### Task 4: A transcript read into a session summary, and its project

**Files:**
- Create:
  - `src/transcripts.ts`;
  - `src/history.ts` (`HISTORY`, the summary, the project match, the kind);
  - `test/transcript-fixtures.ts`, `test/transcripts.test.ts`, `test/history.test.ts`.
- Modify: `src/minutes.ts`, which imports `claudeProjectsDir` instead of its private `projectsDir`, and exports `textOf`, with no change in behaviour.

**Interfaces:**
- Produces (in `src/transcripts.ts`):
  - `claudeProjectsDir(env?: NodeJS.ProcessEnv): string`, moved from `minutes.ts`.
  - `interface TranscriptFile { path: string; id: string; mtimeMs: number }`.
  - `findTranscripts(dir: string, o: { now: number; days: number }): TranscriptFile[]`. It takes `<dir>/<project>/<id>.jsonl` only:
    - top level of each project folder;
    - names matching `/^[A-Za-z0-9][A-Za-z0-9-]{0,127}\.jsonl$/`;
    - regular files by `lstat`;
    - `mtimeMs >= now - days * DAY`.

    A missing `dir` gives `[]`.
  - `class TranscriptSkip extends Error { reason: 'too big' | 'unreadable' }`.
  - `transcriptLines(path: string, o?: { maxLineBytes?: number; maxFileBytes?: number }): Generator<string>`:
    - opens with `openRegular(path, O_RDONLY)` (Task 3), which refuses a non-regular file;
    - a size over `maxFileBytes` throws `TranscriptSkip('too big')` before the first line;
    - an open or stat failure throws `TranscriptSkip('unreadable')`;
    - it reads 64 KiB chunks and yields each line as UTF-8, silently dropping a line over `maxLineBytes`;
    - it closes the fd in `finally`, so an early `break` by the consumer closes it.

    The defaults are `HISTORY.maxLineBytes` and `HISTORY.maxFileBytes`.
- Produces (in `src/history.ts`):
  - `HISTORY` (the table under Settled choices), `INTERACTIVE = ['claude-desktop', 'cli']`;
  - `type SessionSkip = 'not interactive' | 'no prompt' | 'maitre room' | 'temp dir'`;
  - `interface SessionSummary { prompt: string; model: 'haiku' | 'sonnet' | 'opus' | 'fable' | null; startedAt: number | null; lastTimestamp: number | null; cwd: string | null; project: Project | null; branch: string | null; prUrls: string[] }`;
  - `interface SummaryContext { maitreHome: string; tmp: string; projects: Project[] }`;
  - `summarizeSession(lines: Iterable<string>, ctx: SummaryContext): { session: SessionSummary } | { skip: SessionSkip }`:
    - **pure, one pass, with early returns:** a non-interactive first `entrypoint` returns its skip at once. A first `cwd` under `ctx.maitreHome` or `ctx.tmp` returns its skip once the first `entrypoint` has been seen (or the stream has ended without one, which is `not interactive`): `entrypoint` is judged before `cwd` whatever the line order. The maître home is checked before the temp dir, so a test's maître home under `tmpdir()` reads as `maitre room`;
    - **after the pass:** no `entrypoint` at all is `not interactive`, and no real prompt is `no prompt`.
  - `projectOf(cwd: string, projects: Project[]): Project | null`. It matches on a path-segment boundary, against `p.path` itself, `p.path + '--worktrees'`, and anything under either. The longest `p.path` wins. `<project>/.claude/worktrees/…` is already under `p.path`.
  - `sessionKind(s: Pick<SessionSummary, 'project' | 'branch'>): 'code' | 'scratch'`. It is `code` when `project !== null`, and `branch` is non-null and none of `main`, `master`, `dev`, `develop` or `HEAD`.

**The summary's rules:**
- **The prompt** is the first line where `isRealPrompt` holds, clipped to `HISTORY.promptChars`. The starting predicate, to be confirmed in Step 1:
  - `type === 'user'`, `isMeta !== true`, `isSidechain !== true`, `isCompactSummary !== true`, and `message` is an object;
  - the text is `textOf(message.content)` from `src/minutes.ts` (exported), and a content array with any part whose `type` isn't `text` (a `tool_result` part) is not a prompt;
  - the trimmed text is non-empty and doesn't match `MARKER = /^(<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)>|\[Request interrupted)/`. The list is extended with any marker tag Step 1 finds.
- **The model** is `modelKey(message.model)` counted on `type === 'assistant'` lines without `isSidechain`. `unknown` isn't counted. The highest count wins, and a tie goes to the one seen first. None gives `null`.
- **The times:** `startedAt` and `lastTimestamp` come from lines whose `timestamp` gives a finite `Date.parse`.
- **The place:** `cwd` is the first non-empty string `cwd`, and `project` is `projectOf(cwd)`. `branch` is the last non-empty string `gitBranch`.
- **The PR URLs:**
  - **structured:** a top-level `prUrl` string (or wherever Step 1 finds it) is kept only when it matches `PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/`;
  - **in text** (stricter than `room-state.ts`'s unanchored `PR_URL`, on purpose: only a clean owner/repo reaches `gh`'s argv): `/https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+/g` over the raw line;
  - **order:** structured first, then text, each newest first, deduplicated across both lists with the structured entry winning (the raw-line scan finds a structured URL again in its own line), keeping at most `HISTORY.urlsKept`.
- **Malformed lines** (not JSON, not an object) are skipped.

- [ ] **Step 1: Read the real transcript shape, read-only.** Pick 3 to 5 small files from the Claude config dir's `projects/*/`. Include one `claude-desktop`, one `cli`, and one that mentions a PR. Run this, which prints key names and marker values only, never contents:

  ```sh
  node -e 'const fs=require("fs");const seen=new Map();const at=(o,p,out)=>{if(o&&typeof o==="object")for(const k of Object.keys(o)){if(k==="prUrl"||k==="prRepository")out.push(p+k);at(o[k],p+k+".",out)}return out};for(const f of process.argv.slice(1))for(const l of fs.readFileSync(f,"utf8").split("\n")){if(!l)continue;let o;try{o=JSON.parse(l)}catch{continue}if(!o||typeof o!=="object"||Array.isArray(o))continue;const c=o.message&&o.message.content;const shape={type:o.type,keys:Object.keys(o).sort().join(","),isMeta:o.isMeta,isSidechain:o.isSidechain,isCompactSummary:o.isCompactSummary,entrypoint:o.entrypoint,prAt:at(o,"",[]).join(","),content:typeof c==="string"?"string:"+(((/^<([a-z][a-z0-9-]{0,40})>/.exec(c))||[])[1]||(c.startsWith("[")?"bracket":"text")):Array.isArray(c)?"parts:"+c.map(p=>p&&p.type).join("+"):typeof c};const k=JSON.stringify(shape);seen.set(k,(seen.get(k)||0)+1)}for(const [k,n] of [...seen].sort((a,b)=>b[1]-a[1]))console.log(n,k)' <files>
  ```

  From the output, settle the `MARKER` tags, where `prUrl` sits, and the `entrypoint` / `cwd` / `gitBranch` keys. Nothing from the output goes into the repo except marker tag names and key names. Keep the fixtures shaped like what you saw, with invented text.
- [ ] **Step 2: Write the fixture helpers** in `test/transcript-fixtures.ts`:
  - `user(content: string | unknown[], extra?: object)`;
  - `assistant(model: string, extra?: object)`;
  - `meta(text: string)`;
  - `at(ms: number): { timestamp: string }`;
  - `writeTranscript(projectsDir: string, folder: string, id: string, lines: (object | string)[], mtimeMs?: number): string`, which writes JSONL and sets the mtime with `utimesSync`.

  Every text is invented. Every `cwd` is a synthetic string such as `/code/shop`.
- [ ] **Step 3: Write the failing tests** in `test/history.test.ts` (summaries are built from arrays of lines, with `ctx = { maitreHome: '/m', tmp: '/t', projects }`):
  - `only claude-desktop and cli sessions are kept, by the first line that carries an entrypoint`:
    - a first `sdk-cli` and a later `cli` give `not interactive`;
    - `claude-desktop` or `cli` gives a session;
    - no entrypoint gives `not interactive`.
  - `meta, sidechain, tool results, compact summaries, slash commands and hook output are not the first prompt`: one of each before the prompt `add a cart`, which is the result.
  - `a session with no real prompt is skipped as no prompt`.
  - `the first prompt is clipped to 6000 characters`.
  - `the main model is the most frequent through modelKey`:
    - 3 opus and 2 sonnet lines, plus 5 sidechain haiku lines, give `'opus'`;
    - only `'<synthetic>'` gives `null`;
    - 2 fable and 1 sonnet give `'fable'`;
    - a 1-1 tie gives the first seen.
  - `start and last timestamps come from the lines that have one`: garbage timestamps are ignored, and none gives `null` for both.
  - `the first cwd and the last non-empty branch count`.
  - `a cwd under the maître home or the temp dir is skipped`: `/m/worktrees/x` gives `maitre room`, `/t/x` gives `temp dir`, and `/mx/y` is kept.
  - `malformed lines are skipped`: the lines `not json`, `[]`, `42` and `{"type":` among valid ones.
  - `PR URLs: structured first, then text, newest first, deduplicated, strict`:
    - lines mention `…/pull/1` (text), `…/pull/2` (text), `prUrl` `…/pull/3`, `…/pull/1` again (text), `prUrl` `-x` and `prUrl` `https://example.com/o/r/pull/4`;
    - the result is `[…/pull/3, …/pull/1, …/pull/2]`;
    - 60 distinct text URLs keep the newest 50.
  - `projectOf matches on a path boundary, worktrees included, longest first`:
    - with `/code/web`, `/code/webshop`, `/code/shop` and `/code/shop/sub`:
      - `/code/web/src` and `/code/web` give web;
      - `/code/webshop` gives webshop;
      - `/code/shop/.claude/worktrees/x` and `/code/shop--worktrees/x` give shop;
      - `/code/shop/sub/a` gives sub;
      - `/code/shopping` and `/elsewhere` give `null`;
    - a path that exists nowhere still maps.
  - `sessionKind: a project and a feature branch is code`: `main`, `master`, `dev`, `develop`, `HEAD`, no branch or no project is scratch.

  In `test/transcripts.test.ts`:
  - `findTranscripts lists each project folder's top-level jsonl files within the window`. These are left out:
    - a file in a subfolder;
    - `notes.txt` and `bad name.jsonl`;
    - a file older than the window;
    - a symlink and a FIFO.

    A missing dir gives `[]`.
  - `claudeProjectsDir follows an absolute CLAUDE_CONFIG_DIR, else HOME/.claude`: a relative `CLAUDE_CONFIG_DIR` falls back.
  - `transcriptLines drops a line over the cap and still yields the head`: a prompt line, then a line of 1.1 MiB, then a line give two lines.
  - `a file over maxFileBytes is too big before any line`: with `{ maxFileBytes: 1024 }`, a 2 KB file throws `TranscriptSkip` with `reason === 'too big'` on the first `next()`.
  - `a symlink or a FIFO in place of a transcript is unreadable at once, never waited on` (`{ timeout: 5000 }`).
- [ ] **Step 4: Run** `npm run build && node --test dist/test/history.test.js dist/test/transcripts.test.js`. Expected: FAIL on the missing modules.
- [ ] **Step 5: Implement** `src/transcripts.ts` and `src/history.ts` as specified, and switch `minutes.ts` to `claudeProjectsDir`.
- [ ] **Step 6: Run** the same command. Expected: PASS. Then run `npm test`. The minutes and lounge-reception transcript tests must stay green.
- [ ] **Step 7: Commit** `feat(history): read a Claude Code transcript into a session summary`, with the trailer.

### Task 5: Classification with the router's prompt, and the PR pick

**Files:**
- Modify:
  - `src/router.ts`: `routerBody` extracted from `parseRoute`; `callClaude` gains `args`; add `classifyArgs`, `parseTaskType` and `classifyRequest`;
  - `src/pr-watch.ts`: export `ghRunner`, `limiter` and `parseViewState`; `prTick` uses `ghRunner`;
  - `src/outcome-read.ts`: export `PrValue`;
  - `src/history.ts`: the PR pick.
- Test: `test/router.test.ts`, `test/history.test.ts`

**Interfaces:**
- Produces (in `src/router.ts`):
  - `classifyArgs(prompt: string): string[]` is exactly `[...routerArgs(prompt), '--no-session-persistence']`;
  - `parseTaskType(raw: string): { taskType: TaskType; typeGuessed?: true }`:
    - the envelope is handled by `routerBody`, as in `parseRoute`;
    - only a non-empty string `taskType` is required, else a `RouterError`;
    - a type outside `TASK_TYPES` gives `change` with `typeGuessed: true`;
  - `classifyRequest(request: string, env?: NodeJS.ProcessEnv): Promise<{ taskType: TaskType; typeGuessed?: true }>` runs `callClaude(buildRouterPrompt(request, [], []), env, timeout, classifyArgs(prompt))`, with the router's timeout rule.
- Produces (in `src/pr-watch.ts`):
  - `ghRunner(env: NodeJS.ProcessEnv): Gh`, today's inline `gh` closure;
  - `limiter(n: number)`, unchanged.
- Produces (in `src/history.ts`):
  - `PrValue` is imported from `src/outcome-read.ts`, not declared again;
  - `interface PrView { state: PrValue; headRefName: string; number: number }`;
  - `parsePrView(stdout: string): PrView`, which throws `CheckError` on anything else. It is built on the shared state parser exported from `src/pr-watch.ts` (`parseViewState` today, used by the closed-room follow-up) and adds only the `headRefName` string and `number` integer checks;
  - `pickPr(branch: string, views: PrView[]): PrValue | null`: among views whose `headRefName === branch`, the state of the highest `number`, else `null`;
  - `GONE = /Could not resolve to a (Repository|PullRequest)/i`;
  - `resolvePr(s: Pick<SessionSummary, 'branch' | 'prUrls'>, gh: Gh): Promise<PrValue | null>`:
    - runs one at a time over `s.prUrls.slice(0, HISTORY.maxPrChecks)`, calling `gh(['pr', 'view', url, '--json', 'state,headRefName,number'], tmpdir())`;
    - an error whose message matches `GONE` drops that URL;
    - any other error rejects;
    - no branch or no URLs gives `null` with no call.

- [ ] **Step 1: Write the failing tests** in `test/router.test.ts`:
  - `classifyArgs is routerArgs plus --no-session-persistence`. The existing `routerArgs is the exact router call` test stays untouched.
  - `classifyRequest sends the router's prompt with no projects or rooms, and the import-only flag`:
    - the reply is `envelope({ taskType: 'explore' })`, with no room;
    - the result is `{ taskType: 'explore' }`;
    - the one logged argv deepEquals `classifyArgs(buildRouterPrompt('read the docs', [], []))`;
    - this test's env sets `DISABLE_AUTOUPDATER: '1'`. The fake logs only `CLAUDE*` / `ANTHROPIC*` keys, so it isn't asserted.
  - `parseTaskType: an unknown type is change, guessed; garbage is a RouterError`:
    - `mystery` gives `{ taskType: 'change', typeGuessed: true }`;
    - `''`, `not json`, `{"taskType":7}` and an `is_error` envelope throw `RouterError`.
  - `classifyRequest fails with a RouterError on a timeout or a non-zero exit`: `FAKE_CLAUDE_SLEEP_MS: '2000'` with `MAITRE_ROUTER_TIMEOUT_MS: '200'`, and `FAKE_CLAUDE_EXIT: '1'`.

  In `test/history.test.ts`, with a stub `gh` that records its calls:
  - `pickPr picks the highest-numbered PR on the session's branch, ignoring others`: views `[{feat,3,OPEN},{feat,7,MERGED},{other,9,CLOSED}]` give `'MERGED'`, and branch `none` gives `null`.
  - `parsePrView accepts only state, headRefName and a number`: `{"state":"MERGED","headRefName":"feat","number":7}` parses; each of `not json`, `[]`, state `DRAFT`, a missing `headRefName`, a missing `number`, and `number` `1.5` or `"7"` throws `CheckError`.
  - `resolvePr makes at most 10 gh calls, in the summary's order`: 12 URLs give 10 calls, whose argv[2] are the first 10 URLs.
  - `resolvePr drops a URL gh cannot resolve, and rejects on any other failure`:
    - a stub throwing `new CheckError('gh pr: GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)')` for one URL still picks from the others;
    - a stub throwing `new CheckError("gh pr: GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)")` for another URL is dropped the same way;
    - `new CheckError('gh pr: HTTP 502')` rejects.
  - `resolvePr with no branch or no URLs makes no call and gives null`.
- [ ] **Step 2: Run** `npm run build && node --test dist/test/router.test.js dist/test/history.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `parseRoute` keeps every existing error message: `routerBody` throws the same `unusable(…)` texts.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS, with `pr-watch` tests unchanged.
- [ ] **Step 5: Commit** `feat(history): classify a session and pick its PR`, with the trailer.

### Task 6: `maitre history import`

**Files:**
- Create: `src/history-import.ts`, `test/history-import.test.ts`
- Modify:
  - `src/history.ts`: the file, salt hash, line, parser, join and reader;
  - `src/cli.ts`: parse, run, HELP.
- Test: `test/history.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Produces (in `src/history.ts`):
  - `historyFile(env): string` is `$MAITRE_HOME/state/history.jsonl`, and `saltFile(env): string` is `$MAITRE_HOME/state/history.salt`;
  - `sessionHash(saltHex: string, id: string): string` is HMAC-SHA256 with the salt's bytes as key, as 64 hex characters;
  - `interface HistorySession { session: string; kind: 'code' | 'scratch'; project: string | null; taskType: TaskType; typeGuessed: boolean; model: string | null; startedAt: number | null; lastEventAt: number; pr: PrValue | null }`;
  - `historyLine(h: HistorySession): object`. The keys, in this order:
    - `v: 1`, `source: 'claude-code'`, `session`, `kind`;
    - `project`, clipped to `HISTORY.projectChars`;
    - `taskType`, then `typeGuessed: true` only when true;
    - `model`, kept only when it matches `MODEL`, else `null`;
    - `startedAt`, `lastEventAt`, `pr`.
  - `historyUpdateLine(u: { session: string; pr: PrValue; prSeenAt: number }): object` is `{ v: 1, update: 'pr', session, pr, prSeenAt }`;
  - `parseHistoryLine(text: string): { close: HistorySession } | { update: { session: string; pr: PrValue; prSeenAt: number } } | { skip: SkipReason }`:
    - a line over `HISTORY.readLineBytes` is `too long`;
    - `v !== 1` is `version`;
    - a bad `source`, `session` (`/^[0-9a-f]{64}$/`), `kind`, `taskType` or `lastEventAt` is `fields`;
    - a bad `model` gives `null`, a bad `pr` gives `null`, and `project` is clipped.
  - `joinHistory(parsed): { sessions: HistorySession[]; orphans: number }`: the last close line per session wins, and the newest `prSeenAt` update wins.
  - `interface HistoryRead { sessions: HistorySession[]; read: number; skipped: Partial<Record<SkipReason, number>>; orphans: number; rotated: boolean; warning?: string }`;
  - `readHistory(env, opts?: { capBytes?: number }): HistoryRead`, through `readJsonLines` with names `{ line: 'history', file: 'history' }`.
- Produces (in `src/history-import.ts`):
  - `interface ImportOptions { days: number; dryRun: boolean; yes: boolean }`;
  - `interface ImportDeps`:
    - `now?: () => number`;
    - `gh?: Gh` (default `ghRunner(env)`);
    - `classify?: (request: string) => Promise<{ taskType: TaskType; typeGuessed?: true }>` (default `classifyRequest(·, env)`);
    - `confirm?: (question: string) => Promise<boolean>` (default: one stdin line, `y`/`yes`);
    - `out?: (line: string) => void`;
    - `warn?: (line: string) => void`;
    - `maxFileBytes?: number`.
  - `interface ImportReport { transcripts: number; skipped: Partial<Record<SessionSkip | 'in progress' | 'too big' | 'unreadable', number>>; toClassify: number; already: number; toFollow: number; imported: number; left: number; updates: number; declined: boolean }`;
  - `importHistory(opts: ImportOptions, env?: NodeJS.ProcessEnv, deps?: ImportDeps): Promise<ImportReport>`. It throws an `Error` for the stops below, and the CLI prints `maitre: <message>` and exits 1.
- Produces (in `src/cli.ts`):
  - `{ cmd: 'history-import'; days: number; dryRun: boolean; yes: boolean }`, with flags in any order, each at most once, and `--days` parsed as in `stats`;
  - the usage `usage: maitre history import [--days <n>] [--dry-run] [--yes]`;
  - the HELP line `  maitre history import [--days <n>] [--dry-run] [--yes]` and the command line `  history import Import your own Claude Code sessions as context for stats (one Haiku call per new session)`.

**The run, in order** (`now = deps.now()`, `ctx = { maitreHome: maitreHome(env), tmp: tmpdir(), projects: readIndex(env) }`):
1. **Find the files:** `files = findTranscripts(claudeProjectsDir(env), { now, days })`.
2. **Read the record and its salt:**
   - `r = readHistory(env)`. A `warning` stops the run with `history unreadable: …; nothing imported`.
   - `salt = readSalt(env)`. A missing salt gives `undefined`. It opens with `openRegular`, and anything but a regular file holding exactly 64 hex characters stops the run.
   - A missing salt while `r.read > 0` stops the run with `history.salt is missing but history.jsonl has sessions: delete history.jsonl and history.jsonl.1 to start over`.
3. **Sort the files.** For each file:
   - its hash (when there is a salt) in `r.sessions` counts as `already`;
   - a session that is `code`, `OPEN` and has `now - lastEventAt < HISTORY.followMs` is queued for the follow-up;
   - every other file is read with `summarizeSession(transcriptLines(path, { maxFileBytes }), ctx)`;
   - a skip or a `TranscriptSkip` counts under its reason, and `too big` also warns `skipped a transcript over 256 MiB: <path>`;
   - a session with `(lastTimestamp ?? mtimeMs) > now - HISTORY.quietMs` is `in progress`;
   - the rest are to classify.
4. **Print the counts.**
   - `found <T> transcripts changed in the last <days> days; <S> skipped (<n> <reason>, …)`, listing only non-zero reasons in the order `not interactive, no prompt, maitre room, temp dir, in progress, too big, unreadable`;
   - then `<N> sessions to classify (one Haiku call each), <M> already imported` (`M` includes the sessions queued for a follow-up);
   - then, when there are any, `<K> open PRs to check again (gh only)`.
5. **Stop or ask.**
   - `dryRun` prints `dry run: nothing classified or written` and returns.
   - When `N > 0` and not `yes`: `confirm('import them? [y/N] ')`. A no prints `nothing imported` and returns with `declined: true`.
6. **Make the salt** when `N > 0` and there is none: `ensureSalt(env)`. It opens with `openRegular(path, O_WRONLY | O_CREAT | O_EXCL, 0o600)`, and holds 32 random bytes as hex. On `EEXIST` it reads the existing salt.
7. **The pool of `HISTORY.pool`** (`limiter`) runs each session to classify:
   - `pr = sessionKind(s) === 'code' ? await resolvePr(s, gh) : null` runs first;
   - then `classify(s.prompt)`;
   - then `appendJsonLine(historyFile(env), historyLine(…), { names, writeLineBytes: HISTORY.writeLineBytes, rotateBytes: HISTORY.rotateBytes })`. The line's fields:
     - `session: sessionHash(salt, file.id)`, `kind: sessionKind(s)`, `taskType` and `typeGuessed` from the classification, `project: s.project?.name ?? null`, `model: s.model`;
     - `startedAt: s.startedAt`, `lastEventAt: s.lastTimestamp ?? file.mtimeMs`, and `pr`;
   - any throw warns `a session was left for the next run: <first line of the error, shownText 120>` and counts as `left`. A warning never carries the session id.
8. **The follow-ups:**
   - each one finds its transcript by hashing the window's file ids;
   - with none, nothing happens;
   - otherwise it re-summarizes the file, runs `resolvePr`, and appends `historyUpdateLine({ session, pr, prSeenAt: now })` when the result is non-null and differs from the joined `pr`;
   - a `gh` failure warns.
9. **Print** `imported <n> sessions; <left> left for the next run; <u> PR updates`.

- [ ] **Step 1: Write the failing tests** in `test/history.test.ts`:
  - `historyLine has exactly the v1 fields, in order, and typeGuessed only when true`: `Object.keys` deepEqual, for one guessed line and one not.
  - `historyLine clips the project to 100 characters and drops a model that fails MODEL`.
  - `parseHistoryLine skips too long, wrong version and bad fields, and normalizes hostile values`.
  - `joinHistory keeps the last close per session and the newest update, and counts orphans`.
  - `readHistory reads history.jsonl.1 before history.jsonl`.
  - `sessionHash is 64 hex, stable for one salt, different for another, and never contains the id`.

  In `test/history-import.test.ts`. Each test makes a temp root with `home/`, `claude/` and `user/`. The env has `MAITRE_HOME`, `CLAUDE_CONFIG_DIR` (absolute), `HOME`, `DISABLE_AUTOUPDATER: '1'`, and `PATH` without a real `claude` or `gh`. Every external call goes through stub `deps`. The fixtures come from `test/transcript-fixtures.ts`, the index is written with `/code/shop` (`base: 'main'`), and `now` is a fixed `T`.
  - `the counts come before any call, and --dry-run stops there writing nothing`:
    - the fixture holds an `OPEN` code session already imported, so the `open PRs to check again` line exists;
    - `out` holds the three exact count lines (found, to classify, open PRs) and then the dry-run line;
    - there is no `history.jsonl` and no `history.salt`;
    - `classify` and `gh` were never called.
  - `a declined confirmation classifies nothing and writes nothing`: `confirm` resolves `false`, the report has `declined: true`, `out` ends with `nothing imported`, and there are no files.
  - `--yes never asks`: `confirm` is a stub that throws and is never called, `classify` is called once per session to classify, and `out` has no `import them?` line.
  - `one line per kept session, with no text, branch, URL, cwd or raw id`:
    - every line's `session` is `sessionHash(salt, id)`;
    - the raw file contains none of the fixtures' prompts, branches, URLs, ids or `/code/`;
    - `history.jsonl` and `history.salt` are mode `0o600`.
  - `the skips count by reason`: one each of `sdk-cli`, no prompt, a `cwd` under the env's `MAITRE_HOME`, a `cwd` under `tmpdir()`, and one written 1 h before `T`. They give `not interactive`, `no prompt`, `maitre room`, `temp dir` and `in progress`.
  - `a session under 6 hours old is imported by a later run`: run at `T`, then at `T + 7h`.
  - `a re-run classifies only new sessions`: the second run's `classify` count is 0, and `already` equals the first run's `imported`.
  - `a failed classification or gh call leaves the session for the next run`:
    - `classify` rejects for one prompt, or `gh` throws `HTTP 502` for one URL, and there is one warning each with no id;
    - `left` is 2;
    - the next run with working stubs imports both.
  - `a code session's PR is the one on its branch; a gone URL doesn't hold it back`: a session naming one URL whose stub `gh` fails with the real PullRequest text, one with the real Repository text (both exact, as in Task 5), and one URL on its branch imports with that PR's state.
  - `an OPEN PR under 14 days is checked again and a change appends an update`:
    - the stub `gh` flips the PR to `MERGED`, and `readHistory` then gives `pr: 'MERGED'`;
    - a session last active 15 days before `now` makes no `gh` call;
    - with the transcript deleted, there is no call and it stays `OPEN`.
  - `a missing salt with sessions on file stops the import before any call`: rejects `/history\.salt is missing/`.
  - `an unreadable history.jsonl stops the import before any call`: a FIFO in its place rejects `/history unreadable/` (`{ timeout: 5000 }`).
  - `a transcript over the size cap is skipped with a warning` (`maxFileBytes: 1024`).
  - `the pool runs at most 4 at a time`: with 10 sessions and a `classify` stub that tracks how many are in flight, the maximum is ≤ 4 and > 1.
  - `nothing is written under the Claude config dir`: a snapshot of every path, size and mtime under `CLAUDE_CONFIG_DIR` is equal before and after.
  - `maitre history import reads its answer from stdin; EOF is no`. Both cases spawn `bin/maitre history import` with this env:
    - fake `claude` (`fake-claude-router.mjs`, reply `envelope({taskType:'build'})`) and fake `gh` (`fake-gh.mjs`, `FAKE_GH_DATA` `{}`) as sh wrappers in a temp `bin`;
    - the session fixtures carry no PR URL (the fake `gh` with `{}` data fails any `pr view` as a non-GONE error, which would leave the session);
    - `PATH` = that `bin`, then `dirname(process.execPath)`, `/usr/bin` and `/bin`, as `herdrSandbox`'s `env`;
    - `FAKE_CLAUDE_LOG`, `FAKE_GH_LOG`, `DISABLE_AUTOUPDATER: '1'`.

    The cases:
    - `input: ''` prints `nothing imported`, exits 0, writes no files, and logs zero claude and zero gh calls;
    - `input: 'y\n'` exits 0, and the claude log's argv includes `--no-session-persistence`.

  In `test/cli.test.ts`:
  - `parseArgs parses history import and its flags; bad values are usage; HELP lists it`:
    - `['history', 'import']` gives `{ cmd: 'history-import', days: 90, dryRun: false, yes: false }`;
    - `['history', 'import', '--yes', '--days', '7', '--dry-run']` parses;
    - these give the exact usage: `['history']`, `--days` of `0`, `-1`, `1.5` or `abc`, a missing value, a repeated flag, and an unknown flag;
    - `HELP` includes both lines.
- [ ] **Step 2: Run** `npm run build && node --test dist/test/history.test.js dist/test/history-import.test.js dist/test/cli.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `src/history.ts`'s additions, then `src/history-import.ts`, then the CLI. The default `confirm` writes the question to stdout and reads one line with `node:readline` from `process.stdin`; EOF resolves `false`.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): maitre history import`, with the trailer.

### Task 7: The history in `maitre stats`, apart

**Files:**
- Modify:
  - `src/stats.ts`: `cellOf` and `cells` generalized; add `summarizeHistory` and `formatHistory`;
  - `src/cli.ts`: `stats` prints the history section last.
- Test: `test/stats.test.ts`, `test/router.test.ts`, and `test/record-e2e.test.ts` (test 7 only: `section('Origin unknown')` ends at the first line starting with `history:`)

**Interfaces:**
- Consumes: `HistorySession`, `HistoryRead` and `readHistory` (Task 6).
- Produces:
  - `cellOf` and `cells` take items typed `Pick<Outcome, 'taskType' | 'typeGuessed' | 'model' | 'kind' | 'pr'> & Partial<Pick<Outcome, 'v' | 'blocks' | 'parks' | 'closedAt' | 'closedFinalAt' | 'createdAt' | 'lastEventAt' | 'parkedMs' | 'resumedGapMs' | 'stoppedAtCloseMs'>>` (whatever `spanMs` and the room columns read), plus a `roomColumns: boolean` parameter (default `true`). The room fields are read only when `roomColumns` is true. The M5b1 numbers are unchanged. With `false`, `parkedShare`, `medianBlocks` and `medianOpenMin` stay `undefined`, so they print `-`.
  - `interface HistorySummary { from?: number; to?: number; counted: number; cells: Cell[] }`;
  - `summarizeHistory(hs: HistorySession[], o: { now: number; days: number }): HistorySummary`, whose window is `lastEventAt >= now - days * DAY`;
  - `formatHistory(h: HistorySummary, r: HistoryRead, days: number): string[]`.

**Exact copy**, in order:
1. **The header line:**
   - `history: nothing imported yet (maitre history import)` when `r.read === 0`;
   - else `history: <read> lines read[ (rotated file included)][, <from> to <to>]`, then `; <k> skipped (…)` and `; <j> updates without their session` in the same style as the outcomes line.
2. `sessions in the last <days> days: <counted>`
3. `Outside maître (your picks)`
4. **The rows:**
   - with rows: `  these models were picked by you, so their numbers reflect the tasks you gave them`, then the same column header and rows as the M5b1 tables, with `too few to read` under `OUTCOMES.sample`;
   - without: `  none`.

A `warning` from `readHistory` prints to stderr as `maitre: warning: <w>`, and the section shows as empty.

- [ ] **Step 1: Write the failing tests** in `test/stats.test.ts`:
  - `history cells count like rooms, with - for blocks, parked% and open-min`:
    - 6 `change`/`opus` code sessions (2 merged, 1 closed, 1 open, 2 no PR) give, after normalizing spaces, `change opus 6 6 4 2 1 1 2 - 33% - - -`;
    - `mergeRate` is `-`, as `merged + closed < 5`.
  - `history outside the window is not counted`.
  - `the history section prints apart, after Origin unknown, and Routed is unchanged by it`: the CLI with outcomes and history on disk. The Routed rows equal a run without `history.jsonl`, and the history heading comes after `Origin unknown`.
  - `hostile values in history.jsonl never print`. Use separate lines, each valid apart from its one hostile field:
    - a `taskType` of `"\u001b[31mbuild"` is skipped, and the header counts it under `fields`;
    - a `model` of `"a b"` or `"\u001b[2J"` reads as `null` and prints as `other`;
    - a `project` of `"x\ny"` is never printed.

    None of the hostile strings, nor any `\u001b`, appears in stdout.
  - Modify `the first run prints the header and none`: `EMPTY` ends with `history: nothing imported yet (maitre history import)`, `sessions in the last 90 days: 0`, `Outside maître (your picks)` and `  none`. The `lines.length` assertion and every index counted from the end grow by those 4 lines; indices from the start are unchanged.
  - Modify the byte-identical test: with `history.jsonl` and `history.salt` on disk too, the hashes are unchanged.

  In `test/router.test.ts`:
  - extend `the router's prompt and argv are identical with and without an override`: a third route with `history.jsonl` and `history.salt` on disk gives the same argv.
- [ ] **Step 2: Run** `npm run build && node --test dist/test/stats.test.js dist/test/router.test.js`. Expected: the new and modified tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stats): your own sessions, shown apart`, with the trailer.

### Task 8: The isolated e2e

**Files:**
- Create: `test/history-e2e.test.ts`
- Modify:
  - `test/fixtures/fake-claude-router.mjs`: `FAKE_CLAUDE_REPLIES` is a JSON file of `[substring, stdout]` pairs. The first pair whose substring occurs in any argv element answers, else `FAKE_CLAUDE_STDOUT`. Document it in the header comment.
  - `test/fixtures/fake-gh.mjs`: two lists in `FAKE_GH_DATA`, each of URLs. Both print to stderr and exit 1 on `pr view` of a listed URL (the texts are those of the real `gh`, verified). Document them in the header comment.
    - `gone` prints `GraphQL: Could not resolve to a PullRequest with the number of <n>. (repository.pullRequest)`.
    - `goneRepo` prints `GraphQL: Could not resolve to a Repository with the name '<owner>/<repo>'. (repository)`.

**Interfaces:**
- Consumes: `maitre history import`, `maitre stats` and `maitre route` as spawned CLIs; `writeTranscript` and the fixture helpers (Task 4); `herdrSandbox` (`test/herdr-sandbox.ts`).

**The sandbox.** Copy `test/record-e2e.test.ts`'s `before` and its test 1:
- fake `claude` and `gh` in `sb.bin`;
- a `setEnv` that sets the following on both `process.env` and `sb.env`:
  - `HOME`, `CLAUDE_CONFIG_DIR` (`sb.dir/claude`), and `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` under it;
  - `DISABLE_AUTOUPDATER: '1'`, `GIT_CONFIG_NOSYSTEM: '1'`;
  - `FAKE_CLAUDE_LOG`, `FAKE_CLAUDE_REPLIES`, `FAKE_GH_LOG`, `FAKE_GH_DATA`;
- `REALHOME = userInfo().homedir`, taken before the sandbox.

The index holds `{ name: 'shop', path: '/code/shop', base: 'main', branchPrefix: 'maitre/' }`.

**Fixtures**, generated in `before`, with every text invented and a unique marker per session (`MARK-A` …):

| id | entrypoint | first `cwd` | branch | models | PRs | last event | reply |
|---|---|---|---|---|---|---|---|
| A | `claude-desktop` | `/code/shop/.claude/worktrees/a` | `feat/a` | opus ×3 | `prUrl` `…/shop/pull/11` (OPEN, `feat/a`) | 2 days ago | build |
| B | `cli` | `/code/shop--worktrees/b` | `fix/b` | sonnet ×2 | text `…/pull/12` (MERGED, `fix/b`), `…/pull/13` (OPEN, other), `…/pull/99` (`gone`), `https://github.com/o/vanished/pull/98` (`goneRepo`) | 3 days ago | change |
| C | `cli` | `/notes` | none | sonnet | none | 4 days ago | explore |
| D | `sdk-cli` | `/code/shop` | `feat/d` | haiku | none | 2 days ago | (never called) |
| E | `cli` | `<MAITRE_HOME>/worktrees/shop/e` | `maitre/e` | sonnet | none | 2 days ago | (never called) |
| F | `cli` | `/code/shop` | `feat/f` | sonnet | none | 1 hour ago | decide |

- [ ] **Step 1: Write the test file**, with numbered tests that run in order:
  1. `the sandbox: fakes first on PATH, every home under the sandbox`. `command -v` for `claude` and `gh` is in `sb.bin`. `HOME`, `CLAUDE_CONFIG_DIR` and `MAITRE_HOME` all start with `sb.dir`, both in `sb.env` and in `process.env`, and `REALHOME !== process.env.HOME`.
  2. `--dry-run counts and writes nothing`:
     - stdout includes `3 sessions to classify (one Haiku call each), 0 already imported`;
     - there is no `history.jsonl`, no `history.salt`, and no claude or gh call.
  3. `no answer imports nothing`: `input: ''` prints `nothing imported`, exit 0, and there are no files and no claude call.
  4. `yes imports A, B and C`:
     - `input: 'y\n'`, exit 0;
     - 3 claude calls, each with `--no-session-persistence`;
     - gh calls per session ≤ 10, and only `https://github.com/…/pull/<n>` strings in their argv;
     - `history.jsonl` is mode 0600 with 3 lines:
       - A is `code`, `shop`, `build`, `opus`, `OPEN`;
       - B is `code`, `shop`, `change`, `sonnet`, `MERGED`;
       - C is `scratch`, `null`, `explore`, `sonnet`, `null`.
  5. `history.jsonl holds no text, branch, URL, cwd or raw id`: none of the `MARK-*` markers, `feat/`, `fix/`, `github.com`, `/code/`, `/notes` or any fixture id appears in its raw text.
  6. `a re-run imports F once it is quiet, and records A's merge`:
     - rewrite F with its last event 7 hours ago, and its mtime to match;
     - flip `pull/11` to `MERGED` in the gh data;
     - run with `--yes`: exactly one new claude call (F);
     - one update line for A, and `readHistory` gives A `MERGED`.
  7. `maitre stats shows the history apart`:
     - stdout has `Outside maître (your picks)` after `Origin unknown`, with rows for `build opus`, `change sonnet`, `explore sonnet` and `decide sonnet`, each `too few to read`;
     - `Routed` is `  none`.
  8. `nothing was written under the Claude config dir, and config files are byte-identical`:
     - the snapshot (path, size, mtime) of `CLAUDE_CONFIG_DIR`, taken in `before`, is equal;
     - the hashes of the clone's `config/routing.json` and of `$MAITRE_HOME/config.json` are unchanged;
     - read-only on the real home, as Global Constraints exception 2 allows: the e2e's own room paths under `REALHOME/.maitre` do not exist, and the mtimes of the `REALHOME/.maitre` folders that existed in `before` are unchanged (existence and mtime only, never contents or listings).
- [ ] **Step 2: Run** `npm run build && node --test dist/test/history-e2e.test.js`. Expected: PASS. A failure here is a bug in Tasks 4–7: fix it there, in a separate commit on the same branch.
- [ ] **Step 3: Run** `npm test`. Expected: green apart from the named flakes.
- [ ] **Step 4: Commit** `test(history): an isolated end-to-end import`, with the trailer.

### Task 9: Docs

**Files:**
- Modify: `README.md`, `docs/design.md`

- [ ] **Step 1: README.**
  - **Line 24:** the status says M5b2 runs (the owner's table override, `maitre history import`, the history section in stats), and suggestions are M5b3.
  - **Line 54:** "suggestions later (M5b3)".
  - **Line 96:** add `maitre history import [--days <n>] [--dry-run] [--yes]` with a one-line description.
  - **Around lines 134–146 ("Which model"):** add the override, with a JSON example `{"routing": {"models": {"change": "opus"}}}` in `$MAITRE_HOME/config.json`, and the behaviour:
    - entry by entry, on top of `config/routing.json`;
    - an unknown type or model is ignored with a warning;
    - a wrong shape or an unreadable `config.json` gives one warning and the shipped table;
    - a queued request keeps the model it was routed with;
    - nothing writes either file.
  - **The configuration table (line 440):** add a `routing.models` row marked **today**.
  - **After the `maitre stats` bullet (line 249):**
    - the table in force at the top, with its sources;
    - a short "Your own sessions as context" paragraph:
      - what the import reads (interactive `claude-desktop` / `cli` sessions in the window, not maître's rooms, not temp dirs, quiet for 6 hours);
      - that it asks first and costs one Haiku call per new session, with `--no-session-persistence` so it leaves no transcripts;
      - what a line holds and never holds;
      - the hashed session id and the salt;
      - 0600 and rotation;
      - the 14-day `OPEN` follow-up;
      - the "Outside maître (your picks)" section, never counted with routed rooms and never read by the router.
  - **Lines 333, 477, 501, 531–532 (Roadmap):**
    - M5b2 is checked as "The owner's table, and history as context", in the same style as the M5b1 entry (covered by the test suite, including an isolated end-to-end import; the `--no-session-persistence` flag and `gh`'s not-found texts were checked against the real tools, the import itself was not run against a real Claude Code);
    - add an unchecked **M5b3 · Suggestions** entry with the text M5b2 had.
- [ ] **Step 2: `docs/design.md`.**
  - **§6.3 (lines 185–192):**
    - "Base table" adds the `config.json` override, its rules, and `maitre stats` showing the table in force;
    - add "History as context (M5b2, done)": the import, the line, the separate section, and that it is never evidence;
    - "Suggestions" becomes M5b3.
  - **§6.5 (around line 302):** one bullet naming `state/history.jsonl` as a separate file under the same bounded-file rules, read only by stats and the importer.
  - **Roadmap (lines 479–482):** M5b2 renamed and marked done, and M5b3 · Suggestions added.
  - **Line 462:** the comparison row says suggestions are M5b3.
- [ ] **Step 3: Check the docs for the public-repo rules.** Run `git diff -- README.md docs/design.md | grep -nE '/home/|@[a-z0-9.-]+\.[a-z]+'`. Expected: no output. Run `npm test` with `MAITRE_FORBIDDEN_WORDS` set from the owner's environment, if it is set there. Expected: the forbidden-word test passes or is skipped. Never write the list down.
- [ ] **Step 4: Run** `npm run assets && git status --short`. Expected: no changes to tracked art. If Chrome or ffmpeg is missing, say so in the hand-off instead.
- [ ] **Step 5: Commit** `docs: the owner's table and history as context (M5b2)`, with the trailer.
