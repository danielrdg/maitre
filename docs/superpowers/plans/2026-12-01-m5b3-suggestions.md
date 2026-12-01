# M5b3 · Suggestions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `routing.learn: true`, `maitre stats` prints one verdict per task type (a suggested table change or the reason there is none) and a paste-ready `routing` section; with it off, the output is unchanged byte for byte.

**Architecture:**
- A pure `suggest()` in a new `src/suggest.ts` reads the joined outcome lines and the table in force, and returns one `Verdict` per task type.
- `formatSuggestions()` in the same file turns the verdicts into lines.
- `effectiveTable` learns `routing.learn`, keeps the shipped table, and counts what the paste block must leave out.
- `maitre stats` loads the table once and prints the section between `Origin unknown` and the history lines.

**Tech Stack:** Node ≥ 20, strict TypeScript, zero runtime dependencies, `node:test` (tests compile to `dist/test`, run with `npm test`).

**Spec:** `docs/superpowers/specs/2026-12-01-m5b3-design.md`. It is local only, since the repo git-ignores `docs/superpowers/specs/`; a copy sits in the worktree.

## Global Constraints

**Thresholds.** One object in `src/suggest.ts`, verbatim: `export const LEARN = { windowDays: 90, upSettled: 8, upBelow: 0.6, downSettled: 15, downAtLeast: 0.9, downNewest: 10, downNoPrBelow: 0.25 } as const;` Above it goes the comment `// Provisional: set from the 29-11 outline, before any real data. Recalibrate from the record.`

**Model order.** `MODELS` from `src/routing-table.ts`: `haiku` < `sonnet` < `opus`.

**Evidence window.** Fixed at `LEARN.windowDays` (90) on close time, `closedFinalAt ?? closedAt ?? createdAt` ≥ now − 90 days. It never follows `--days`.

**What the rules count.** Only lines that meet all of these:
- `v === 2`;
- `via === 'route'`;
- `typeGuessed === false`;
- `tableModel` is non-null;
- `model === tableModel`.

**Never written.** Nothing writes `config.json` or `config/routing.json`. `buildRouterPrompt` and the router are unchanged. `EffectiveTable.warnings` never carries anything about `learn`.

**Repo rules:**
- English in code, docs and commits.
- Comments only where a reader would otherwise break something.
- Text built from config keys goes through `safeLine` (see `shown` in `routing-table.ts`).

**Public repo.** No employer name, work email or personal path in any committed file. Before each commit, run `git diff --cached | grep -inE "$MAITRE_FORBIDDEN_WORDS_RE"` (the controller supplies the words at runtime). It must print nothing.

**Commits:**
- Identity: `danielrdg <dani.araujo2002@gmail.com>`, already set in the worktree.
- Conventional message.
- Trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

**Test isolation.** Tests use a temporary `MAITRE_HOME`, never the real `~/.maitre`, and make no network calls.

**No subagents.** Implementers never dispatch subagents.

**Worktree.** The worktree gets its own `npm ci`, never a `node_modules` symlink. Stage files by name, never `git add -A`.

## Review Focus

1. **A `routing.models` entry equal to the shipped model** (`{"change":"sonnet"}` while `routing.json` says sonnet), with a suggestion for another type. The paste block keeps that entry, since it is an existing override, and the round-trip still gives the intended table. Pinned in Task 4.
2. **A type whose every code room still has its PR `OPEN`.** The reason is "no settled PRs yet", never "no code rooms" and never a rate. Pinned in Task 3.
3. **Lines closed in the future relative to `now`,** from clock skew or a golden fixture. They count (the window has only a lower bound) and nothing throws. Pinned in Task 3.
4. **`routing` present but `routing.models` the wrong shape, with `learn: true`.** Suggestions are on. The paste block leaves out the bad `models` and says so. Pinned in Task 2 and Task 4.
5. **Two types fire at once** (`change` Up, `build` Try down). There is one paste block with both, and each type's line is printed in `TASK_TYPES` order. Pinned in Task 4.

---

### Task 1: Golden output with `learn` off (on today's code)

This task runs **before** any product change, so the golden file records what `main` prints.

**Files:**
- Create: `test/fixtures/stats-learn/outcomes.jsonl`, `test/fixtures/stats-learn/config.json`, `test/fixtures/stats-learn/stats-off.txt`
- Create: `test/suggest-cli.test.ts`

**Interfaces:**
- Produces: the fixture directory used again by Task 5, and a helper in `test/suggest-cli.test.ts`, `homeWith(config: object, extraLines?: string[]): string`. It copies the fixture's `outcomes.jsonl` to `<tmp>/state/outcomes.jsonl`, writes `config` to `<tmp>/config.json`, and returns the temporary `MAITRE_HOME`.

**The fixture.** Every timestamp falls in the year 2099 (`Date.UTC(2099, 0, d)`), so the 90-day window always admits it and the printed dates never change. Lines, all `v: 2`, `via: 'route'`, `typeGuessed: false`, `model === tableModel`:
- `change` on sonnet: 8 code rooms, 3 `MERGED` and 5 `CLOSED`. This would fire Up.
- `build` on opus: 15 code rooms, all `MERGED`, plus 2 code rooms with `pr: null`. This would fire Try down.
- `simple` on haiku: 2 scratch rooms (`kind: 'scratch'`, `pr: null`).
- One `via: 'hand'` `change` room on opus, `CLOSED`.

The fixture's `config.json` is `{"roots": [], "projects": {}}`.

- [ ] **Step 1:** Write the fixture files, then build: `npm run build`. Generate the golden file with `MAITRE_HOME=<tmp with the fixture> node bin/maitre stats > test/fixtures/stats-learn/stats-off.txt`, run from `main`'s code (this worktree, before any change). Check that the file has no `Suggestions` line and that `Routed` shows both rows.
- [ ] **Step 2: The test.**

```ts
test('stats with no learn key prints the golden output', () => {
  const r = run(homeWith({ roots: [], projects: {} }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, readFileSync(GOLDEN, 'utf8'));
});
test('stats with learn false prints the golden output', () => {
  const r = run(homeWith({ roots: [], projects: {}, routing: { learn: false } }));
  assert.equal(r.stdout, readFileSync(GOLDEN, 'utf8'));
});
```

  `run` spawns `process.execPath bin/maitre stats` with `{ ...process.env, MAITRE_HOME: home }`, like `test/stats.test.ts:158`. `GOLDEN` is resolved from the source tree, as `ROOT` is in `test/stats.test.ts`, since fixtures are not copied to `dist`.
- [ ] **Step 3:** Run `npm test`. Both tests pass on today's code, which is expected: they guard against later changes. Then prove they can fail: append a line to the golden file, run again, see red, and revert.
- [ ] **Step 4:** Commit: `test: golden maitre stats output with routing.learn off`.

### Task 2: `routing.learn` and the shipped table in `effectiveTable`

**Files:**
- Modify: `src/routing-table.ts`, `src/stats.ts` (`formatTable`, plus a new `loadTableSafe`)
- Test: `test/routing-table.test.ts`, `test/stats.test.ts`

**Interfaces:**
- Produces, on `EffectiveTable`, the new fields:
  - `learn: boolean`;
  - `learnWarning?: string`;
  - `fileTable: ModelTable`;
  - `droppedModels: number` (entries of `routing.models` not applied; a `models` of the wrong shape counts 1);
  - `droppedRoutingKeys: number` (keys in `routing` other than `learn` and `models`).
- Produces, in `src/stats.ts`: `loadTableSafe(load: () => EffectiveTable): EffectiveTable | { error: string }`. The never-throw logic moves here from `tableLines`, and `tableLines(load)` becomes `formatTable(loadTableSafe(load))`.
- `formatTable` prints `  warning: ${t.learnWarning}` after the existing warnings, only when it is set.

- [ ] **Step 1: Failing tests** in `test/routing-table.test.ts`:

```ts
test('learn true is on, silent', () => {
  const t = effectiveTable(SHIPPED, { routing: { learn: true } });
  assert.equal(t.learn, true); assert.equal(t.learnWarning, undefined); assert.deepEqual(t.warnings, []);
});
test('learn absent or false is off, silent', () => {
  for (const c of [undefined, {}, { routing: {} }, { routing: { learn: false } }]) {
    const t = effectiveTable(SHIPPED, c); assert.equal(t.learn, false); assert.equal(t.learnWarning, undefined);
  }
});
test('learn of another type is off with a learnWarning, never in warnings', () => {
  for (const v of ['yes', 1, null, {}]) {
    const t = effectiveTable(SHIPPED, { routing: { learn: v } });
    assert.equal(t.learn, false);
    assert.equal(t.learnWarning, 'config: routing.learn must be true or false; suggestions are off');
    assert.deepEqual(t.warnings, []);
  }
});
test('learn is read when models has the wrong shape', () => {
  const t = effectiveTable(SHIPPED, { routing: { learn: true, models: 'x' } });
  assert.equal(t.learn, true); assert.equal(t.droppedModels, 1);
});
test('fileTable is the shipped table under an override; dropped counts', () => {
  const t = effectiveTable(SHIPPED, { routing: { models: { change: 'opus', build: 'gpt', nope: 'haiku' }, extra: 1 } });
  assert.deepEqual(t.fileTable, SHIPPED); assert.equal(t.table.change, 'opus');
  assert.equal(t.droppedModels, 2); assert.equal(t.droppedRoutingKeys, 1);
});
test('an unreadable config.json is learn off', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-learn-'));
  writeFileSync(join(home, 'config.json'), '{');
  assert.equal(loadTable({ ...process.env, MAITRE_HOME: home }).learn, false);
});
```

  The existing test at `test/routing-table.test.ts:53` stays as it is. In `test/stats.test.ts`, add `formatTable` printing the `learnWarning` line last, before the queued-requests line, and no line when it is absent.
- [ ] **Step 2:** `npm test`. The new tests fail, since the fields don't exist yet.
- [ ] **Step 3:** Implement as listed under Interfaces. `learn` is `routing.learn === true` whenever `routing` is an object. `learnWarning` is set when `learn` is neither `undefined`, `true` nor `false`.
- [ ] **Step 4:** `npm test`. Everything passes, including Task 1's golden tests.
- [ ] **Step 5:** Commit: `feat: read routing.learn and keep the shipped table`.

### Task 3: `suggest()`, the rules

**Files:**
- Create: `src/suggest.ts`
- Test: `test/suggest.test.ts`

**Interfaces:**
- Consumes: `Outcome` (`src/outcome-read.ts`), and `EffectiveTable`, `MODELS` and `RouteModel` (`src/routing-table.ts`, Task 2).
- Produces:

```ts
export interface Counts { lines: number; code: number; merged: number; closedUnmerged: number; settled: number; open: number; noPr: number; mergeRate?: number; noPrShare?: number; since?: number }
export type Reason =
  | { why: 'no-code' } | { why: 'no-settled' } | { why: 'too-few' }
  | { why: 'top' } | { why: 'between' }
  | { why: 'down-unmet'; unmet: 'settled' | 'newest-closed' | 'no-pr-share' }
  | { why: 'bottom' } | { why: 'target'; target: RouteModel; counts: Counts };
export interface Verdict {
  taskType: TaskType; model: RouteModel; counts: Counts;
  suggestion?: { rule: 'up' | 'down'; to: RouteModel; target?: Counts };
  reason?: Reason;
}
export function suggest(outcomes: Outcome[], t: EffectiveTable, o: { now: number }): Verdict[];
```

  It returns one verdict per type, in `TASK_TYPES` order, with exactly one of `suggestion` or `reason`. `since` is the minimum `createdAt` of the current cell's lines. `mergeRate` is set only when `settled > 0`, `noPrShare` only when `code > 0`.

**The algorithm.** The spec's "Which lines count" and "The rules" sections decide it. Implement them as written:
- **Restart point:** the largest `createdAt` among type T's counting lines whose `tableModel !== table[T]`.
- **Current cell:** lines with `tableModel === table[T]` and `createdAt` greater than the restart point.
- **Newest settled:** the newest 10 settled lines, sorted by close time, descending.
- **Reason order:**
  1. `no-code`;
  2. `no-settled`;
  3. `too-few` (`settled < 8`);
  4. Up fires: suggest one model up, or `top` on opus;
  5. `mergeRate < 0.9` gives `between`;
  6. Try down's conditions, in order: `settled < 15`, then `newest-closed`, then `noPrShare ≥ 0.25`. The first unmet one gives `down-unmet`;
  7. on haiku: `bottom`;
  8. the target-cell check (below): `target`;
  9. otherwise, suggest one model down.
- **The target-cell check:** take T's counting lines with `tableModel === M′`, with no restart point. If `settled ≥ 8` and `mergeRate < 0.6`, the verdict is `target`.
- **Up's context:** when M′ has lines in the window, `suggestion.target` carries M′'s counts.

- [ ] **Step 1: Failing tests** in `test/suggest.test.ts`. Use an `out()` builder like the one in `test/stats.test.ts`, with `NOW = Date.UTC(2026, 11, 1, 12)` and lines closed one day before `NOW` unless a test says otherwise. Each item below is one test, with assertions on `taskType`, `suggestion` and `reason.why`:
  1. **Up at the boundary.** `change`/sonnet, 8 settled, 4 merged (50 %) → `{rule:'up', to:'opus'}`. 7 settled, 3 merged → `too-few`.
  2. **Up threshold edge.** 10 settled, 6 merged (60 %) → `between`, not Up. 10 settled, 5 merged → Up.
  3. **`top`.** `build`/opus, 8 settled, 2 merged → `top`, with no suggestion.
  4. **Try down at the boundary.** `build`/opus, 15 merged and 0 code with no PR → `{rule:'down', to:'sonnet'}`. With 14 merged → `down-unmet` / `settled`.
  5. **Try down rate edge.** 20 settled, 18 merged (90 %), with the 2 `CLOSED` the oldest → down. 17 merged of 20 (85 %) → `between`.
  6. **`newest-closed`.** 20 settled, 19 merged, with the one `CLOSED` among the newest 10 by close time → `down-unmet` / `newest-closed`. The same line as the 11th newest → down.
  7. **No-PR share.** 15 merged plus 5 code rooms with `pr: null` (25 %) → `down-unmet` / `no-pr-share`. Plus 4 (21 %) → down.
  8. **`bottom`.** `simple`/haiku, 15 merged → `bottom`.
  9. **`no-code`.** Only scratch rooms → `no-code`.
  10. **`no-settled`.** Code rooms all `OPEN`, or `pr: null` → `no-settled`, with `counts.open` and `counts.noPr` right.
  11. **Never counted.** Each of these, added to a fixture that otherwise fires Up, must not change the verdict:
      - `via:'hand'`;
      - `via:null`;
      - `v:1`;
      - `typeGuessed:true`;
      - `model:'opus', tableModel:'sonnet'`;
      - a line closed `NOW - 91 days`.

      Also: a fixture that fires Up only when those lines count gives `too-few`.
  12. **The window ignores nothing else.** A line closed `NOW - 60 days` counts, and so does one closed at `NOW - 89.5 days` (this kills `windowDays` 90→89). A line closed in the year 2099 counts. Nothing throws.
  13. **Restart.**
      - 8 settled bad lines with `tableModel:'sonnet'`, then 1 line with `tableModel:'opus'` created later, then 2 settled sonnet lines, while the table now says sonnet for `change` (an owner who went back) → `too-few` with `counts.settled === 2`. The sonnet lines before the opus line don't count.
      - The same, with 8 more bad sonnet lines after it → Up.
  14. **Target check blocks Try down.**
      - The table has `change`: opus.
      - 15 merged opus lines created after 8 sonnet lines with 2 merged.
      - Result: `target`, with `target:'sonnet'` and sonnet's counts.
  15. **Up is not blocked by a good target.**
      - The table has `change`: sonnet.
      - Sonnet has 8 settled, 2 merged, created after 15 merged opus lines.
      - Result: Up to opus, with `suggestion.target.settled === 15`.
  16. **Order and count.** The result has 5 verdicts, in `TASK_TYPES` order.
- [ ] **Step 2:** `npm test`. They fail, since the module doesn't exist.
- [ ] **Step 3:** Implement `src/suggest.ts` as specified.
- [ ] **Step 4:** `npm test`. Everything passes.
- [ ] **Step 5: Mutation check.** For each `LEARN` field, change the value by one step and run `npm test`:
  - `upSettled` 8→7;
  - `upBelow` 0.6→0.61;
  - `downSettled` 15→14;
  - `downAtLeast` 0.9→0.91 (18 of 20 then turns `between`);
  - `downNewest` 10→11;
  - `downNoPrBelow` 0.25→0.26;
  - `windowDays` 90→89.

  Confirm that at least one test goes red each time, then restore the value. Record the seven results in the report. If a mutation survives, add the boundary test that kills it.
- [ ] **Step 6:** Commit: `feat: suggest table changes from the outcome record`.

### Task 4: `formatSuggestions()` and the paste block

**Files:**
- Modify: `src/suggest.ts`
- Test: `test/suggest.test.ts`

**Interfaces:**
- Produces: `formatSuggestions(vs: Verdict[], t: EffectiveTable, ctx: { configPath: string; unreadable: boolean }): string[]` and `pasteRouting(vs: Verdict[], t: EffectiveTable): { routing: { learn: true; models?: Partial<ModelTable> } } | undefined` (`undefined` when there is no suggestion).

**Copy pinned by the spec:**
- the title: `Suggestions (routing.learn; last 90 days; the thresholds are provisional)`;
- when `unreadable`, the section is exactly the title plus `  outcomes unreadable; no suggestions`;
- when there are dropped entries or keys: `  invalid entries in routing.models are left out` and/or `  N other keys in routing are left out`;
- the block intro: `  To apply, replace the "routing" section of ${configPath} with:`;
- the JSON: `JSON.stringify(block, null, 2)`, with each line prefixed by two spaces.

Each type's line is `  ${type.padEnd(7)} ${model.padEnd(6)} ${text}`. The text is the builder's wording within the spec's "What maître stats prints" section:
- a suggestion names the rule, the target, the settled count, the merged count and rate, and the `since` date (`YYYY-MM-DD`);
- Try down ends with `(an experiment)`;
- Up with target counts adds `; <target> here before: N settled, R%`;
- each reason is one line that names its numbers.

- [ ] **Step 1: Failing tests:**
  1. **Paste block keeps overrides and adds the suggestion.** `routing.models` is `{simple:'sonnet'}` and `change` fires Up → `{routing:{learn:true, models:{simple:'sonnet', change:'opus'}}}`.
  2. **Back to the shipped model drops the key.** `routing.models` is `{build:'sonnet'}` (shipped: opus), and `build` fires Up to opus → `models` has no `build`. If nothing else is left, `models` is absent.
  3. **Review Focus 1.** An override equal to the shipped model (`{change:'sonnet'}`), plus a suggestion for `build` → the block keeps `change:'sonnet'`.
  4. **Round-trip.** For tests 1 to 3, `effectiveTable(SHIPPED, pasteRouting(...)).table` equals the table in force with each suggestion applied.
  5. **Dropped entries.** `droppedModels: 2` prints the invalid-entries line. `droppedRoutingKeys: 1` prints `  1 other keys in routing are left out`. Neither line appears when both are 0.
  6. **Review Focus 5.** `change` Up plus `build` down → one block with both, and the type lines in `TASK_TYPES` order.
  7. **Unreadable.** `unreadable: true` → exactly the 2 lines.
  8. **No suggestion.** No block and no block intro, only the title and five type lines.
  9. **Every `Reason` variant** produces a line containing its key number (for `too-few`, the settled count and `8`; for `target`, the target model and its rate).
- [ ] **Step 2:** `npm test`. Red.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`. Green.
- [ ] **Step 5:** Commit: `feat: print suggestions and a paste-ready routing section`.

### Task 5: Wire `maitre stats`

**Files:**
- Modify: `src/cli.ts`, the `stats` branch (around `src/cli.ts:503`)
- Test: `test/suggest-cli.test.ts`

**Interfaces:**
- Consumes:
  - `loadTableSafe` and `formatTable` from Task 2;
  - `suggest` and `formatSuggestions` from Tasks 3 and 4;
  - `configPath(env)` from `src/config.ts`.

**What changes:**
- `const t = loadTableSafe(() => loadTable(process.env))`, then print `formatTable(t)`, the outcome tables as today, and, when `!('error' in t) && t.learn`, `formatSuggestions(suggest(r.outcomes, t, { now: Date.now() }), t, { configPath: configPath(process.env), unreadable: r.warning !== undefined })`. The history section follows.
- With `learn` off, the output is exactly what it was.

- [ ] **Step 1: Failing tests** in `test/suggest-cli.test.ts`, using Task 1's fixture:
  1. **The section with `learn: true`.**
     - The section appears after `Origin unknown` and before the `history:` line.
     - The `change` line suggests opus.
     - The `build` line suggests sonnet `(an experiment)`.
     - The block holds `change:'opus'` and `build:'sonnet'`.
     - `simple` says no code rooms.
  2. **The golden tests from Task 1 still pass.**
  3. **Nothing written.**
     - Record the bytes and mtime of `config.json` and `config/routing.json` (the repo's file, at `ROOT/config/routing.json`).
     - Run stats with `learn: true`.
     - Both are unchanged.
  4. **`learn: "yes"`.**
     - Stats prints the golden output plus one `  warning: config: routing.learn must be true or false; suggestions are off` line in the table section, and no `Suggestions`.
     - The route path is unaffected: `loadTable` on that home returns `warnings: []`.
  5. **Unreadable outcomes.**
     - `state/outcomes.jsonl` is a directory, so the read fails. First confirm that `readTail` in `src/jsonl-file.ts` throws on a directory (EISDIR) rather than taking the `ENOENT` path; if it doesn't, make the file unreadable another way.
     - The section is the 2-line form, and the exit code is 0.
  6. **Missing `routing.json`.** Not testable without moving the repo's file, so it is not tested. The `'error' in t` guard is covered by type-checking.
- [ ] **Step 2:** `npm test`. Red (items 1, 4 and 5).
- [ ] **Step 3:** Implement the wiring.
- [ ] **Step 4:** `npm test`. Everything green.
- [ ] **Step 5:** Commit: `feat: maitre stats prints suggestions when routing.learn is on`.

### Task 6: Docs

**Files:**
- Modify: `README.md`, `docs/design.md`, `docs/guide.md`

**What changes:**
- **`README.md:219`**, the comparison table cell: replace `(*suggestions planned, M5b3*)` with a clause saying that, with `routing.learn`, `maitre stats` suggests table changes for you to apply (M5b3).
- **`README.md:272`**, the roadmap: tick M5b3. Text: what it does, "suggests only, nothing writes the table, the router's prompt is unchanged", "the thresholds are provisional until there is real data", and "covered by unit and CLI tests; not run on real data". If it changes the line at `README.md:220` (Maturity), add M5b3 there.
- **`docs/design.md`:**
  - lines 16, 192, 468 and 489 state what was built;
  - §6.3 "Suggestions (M5b3)" becomes the built behaviour, in 4 to 6 lines: the window, what counts, Up, Try down, the target check (Try down only), and the paste block;
  - §7.1 gets a "What M5b3 built" paragraph listing the 8 designer's calls from the spec.
- **`docs/guide.md`:**
  - a `routing.learn` paragraph after the routing override paragraph (around line 96);
  - a sentence in the stats paragraph (line 201) replacing "suggestions for the table are M5b3";
  - a `routing.learn` row in the configuration table (around line 329), in the same format as the `routing.models` row, marked **today**.
- **Anchors:** run the repo's test suite. `test/lounge/assets.test.mjs` pins the README headings and the M4 tick. Check every changed link and anchor by hand.

- [ ] **Step 1:** Edit the three files.
- [ ] **Step 2:** `npm test`. Green.
- [ ] **Step 3:** Commit: `docs: M5b3 suggestions`.
