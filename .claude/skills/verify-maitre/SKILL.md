---
name: verify-maitre
description: For a maitre pass run that has a run folder - prove a maitre pull request's behavior on the running product (CLI output, the lounge in headless Chrome, the pass on fakes) and save the evidence in that run folder.
disable-model-invocation: true
---

# Verify a maitre pull request

You are in a detached checkout of the PR's head. `$RUN` below is the run folder you were given (an absolute path). maitre starts you with `MAITRE_VERIFY_RUN=$RUN` and `MAITRE_HOME=$RUN/home` already set. Every file you make goes there, never in the checkout: a tracked change in the checkout turns the verdict into BLOCKED.

## Absolute rules

- Never touch `~/.maitre`, the installed `maitre.service`, herdr, tmux sessions, the owner's Chrome profile, or anything on GitHub that writes. Read-only `gh pr view`/`gh pr diff` are fine.
- Run maitre only through `scripts/verify-run.mjs`. It sets `MAITRE_HOME=$RUN/home`, `HOME=$RUN/user`, the XDG and Claude config dirs under `$RUN/user`, and puts `$RUN/fakebin` first on `PATH`, where `herdr`, `tmux`, `gh`, `claude`, `systemctl`, `notify-send`, `xdg-open`, `gnome-extensions` and `gsettings` are stubs that fail. Each Bash call starts a fresh shell, so an `export` from an earlier call is gone; a bare `node bin/maitre` would fall back to the owner's `~/.maitre`.
- Never run `npm run assets` or `scripts/capture-assets.mjs` (they rewrite tracked files), `maitre setup` without `--dry-run`, `maitre` with no arguments, `maitre open`, `maitre prompt`, `maitre serve`, or a test with `MAITRE_E2E_CLAUDE` set.
- Never `npm install`: it can rewrite `package-lock.json`. Use `npm ci`.
- Tests are supporting evidence. A behavior change is proved by running the product.

## Launch

The checkout has no `node_modules` and no `dist`:

```sh
npm ci --no-audit --no-fund
npm run build
```

Read the diff to decide what to prove: `git diff --stat origin/main...HEAD` when the base is fetched, else the changed-file list in your brief.

## Doctor

```sh
node scripts/verify-run.mjs doctor "$RUN"
```

It prints the node version, the run folder, the `MAITRE_HOME` every command will use (it must be `$RUN/home`), whether `dist` and `puppeteer-core` are there, the Chrome path and whether ffmpeg has libx264. Exit 1 means something is missing: fix it with the hint shown, or return BLOCKED naming it. Save the output as evidence when the run depends on it:

```sh
node scripts/verify-run.mjs doctor "$RUN" > "$RUN/doctor.txt"
```

## Budget

The run has a time limit, set by the pass (45 minutes for maitre today). A run that hits it is BLOCKED, whatever it had already proved: the pass takes the verdict only from your final answer. Plan the proof to end by half the limit.

- A test-only PR is proved by one run of the reached test files and one forced failure that the new or changed test catches: the bug put back, or a mutation of the line under test. Make it in `dist/` when you can; a tracked file you edit must be back to its original before you answer.
- When the PR is about flakiness, add at most two runs under load.
- As soon as the evidence is enough, write the verdict to `$RUN/verdict.json`, in the shape of the final answer, then clean up and answer.
- Never start a long step without `$RUN/verdict.json` already written, and let that step only improve it. The pass does not read the file; it stays in the run folder for the owner if the run is cut.

## Drive

Pick the kinds the diff reaches. Most PRs need one or two.

### CLI behavior

```sh
node scripts/verify-run.mjs cli "$RUN" --name <label> -- <maitre args>
```

This runs `node bin/maitre <args>` on the throwaway home, writes `$RUN/cli-<label>.txt` with the command, the home, stdout, stderr and the exit code, and exits with maitre's exit code. For state the command reads, write it into `$RUN/home` first, in the shapes the tests use:

- A fake project: `mkdir -p "$RUN/projects/app" && git -C "$RUN/projects/app" init -q`, then `node scripts/verify-run.mjs cli "$RUN" --name index -- index --root "$RUN/projects"`.
- A fake room with events: `MAITRE_HOME="$RUN/home" node scripts/replay-events.mjs test/fixtures/hook-events.jsonl --room "Demo Room" --delay 0`.
- `config.json`, room files, briefs and pass jobs: copy the shapes from the matching `test/*.test.ts` (`test/verify.test.ts`, `test/pass.test.ts`, `test/rooms.test.ts`).

Show the behavior before and after when the PR changes it: run the same command on `origin/main` only if a second checkout already exists in your brief; otherwise state the expected old output from the diff.

### The lounge

Start it on a free port, owned by the run:

```sh
node scripts/verify-run.mjs lounge "$RUN"          # the demo lounge, simulated agents
node scripts/verify-run.mjs lounge "$RUN" --live   # the live lounge on the throwaway home
```

It prints the URL (with its key) and writes it to `$RUN/lounge.url`; the log is `$RUN/lounge.log`, with the key redacted. `lounge.url` holds the key: never name it as evidence. Use `--live` when the change is about real rooms, sessions or the API; feed it rooms first with `scripts/replay-events.mjs` as above. Then record it:

```sh
MAITRE_VERIFY_RUN="$RUN" node scripts/verify-capture.mjs --url "$(cat "$RUN/lounge.url")" --out "$RUN" --name lounge --wait-for '[data-ready]' --seconds 8
```

`[data-ready]` is set by `lounge/js/main.js` after the first drawn frame; `#lounge` is static markup and proves nothing. The capture writes `lounge.png`, `lounge.mp4` and `lounge.json`. It blocks every request to another origin, and exits 1 when the page threw, logged a console error, asked for another origin, or never became ready; `lounge.json` says which. Before claiming PASS, read `lounge.json` (its `pageErrors`, `consoleErrors`, `strayRequests` and `error` must be empty or absent) and open the PNG to check that it shows what the PR claims. Use `--allow-errors` only when the PR is about an error the page shows, and say so in the verdict. For a state you have to reach first (a panel open, a language), add it to the URL (`&lang=pt-BR`) or capture after driving the page; the lounge's own query flags are in `lounge/js/`. Keep `MAITRE_VERIFY_RUN="$RUN"` on the capture command, so cleanup can find a Chrome left by a crash.

### Tests

Run only the test files the diff reaches, never the full `npm test`: you run on the owner's machine while rooms work, where the full suite's timing tests fail under load and would read as false ISSUES; CI runs the full suite for the gate. The build from Launch compiles them once; then, for each reached file:

```sh
node --test dist/test/<name>.test.js >> "$RUN/tests.txt" 2>&1
node --test test/lounge/<name>.test.mjs >> "$RUN/tests.txt" 2>&1
```

A reached file is a test of a changed source file (`src/x.ts` -> `test/x.test.ts`, `lounge/js/x.js` -> `test/lounge/x.test.mjs`) or a changed test file itself. After a change to a `test/*.ts` file, run `npm run build` again first.

### The pass itself

A change to `src/verify.ts`, `src/pass.ts` or `src/gate.ts` is proved on fakes, never against a real PR or merge. Follow `setup()` in `test/verify.test.ts`: write `config.json` and the project index into `$RUN/home`, then replace the stubs in `$RUN/fakebin` with fakes for `gh` (prints the PR JSON), `git` (handles `worktree add`, `rev-parse`, `status`) and `claude` (prints a verdict envelope and writes an evidence file), and run:

```sh
node scripts/verify-run.mjs cli "$RUN" --name pass -- pass verify https://github.com/acme/app/pull/7
```

`$RUN/fakebin` comes first on `PATH`, so the fakes shadow the real tools. Show the exit code and the `verdict.json` the command copied under `$RUN/home/state/pass/evidence/`. For the gate, `pass status`, `hold` and `release` work the same way on job files in `$RUN/home/state/pass/`.

## Evidence

- Every file named in the verdict lives in `$RUN`: `cli-*.txt`, `lounge.png`, `lounge.mp4`, `lounge.json`, `lounge.log`, `tests.txt`, `doctor.txt`. Never `lounge.url`.
- Kinds: `output` for `cli-*.txt`, `log` for logs and test output, `screenshot` for PNGs, `video` for MP4s.
- Each `shows` says what the file proves about the PR, in one line ("`room list` prints the new model column for both rooms").
- PASS needs a check that ran the product and at least one evidence file from it. A capture that exited non-zero is not evidence of a working lounge. When the product could not run (Chrome missing, the build failing), the verdict is BLOCKED with the reason, not PASS on tests alone.

## Cleanup

```sh
node scripts/verify-run.mjs cleanup "$RUN"
```

It stops every process started for the run (the lounge, a Chrome left by a crash): each process whose environment has `MAITRE_VERIFY_RUN=$RUN`, with TERM and then KILL. It deletes nothing, so the evidence stays. Run it before your final answer; maitre runs it again when the run ends (`projects.<name>.pass.cleanup`), and then stops any process still marked with the run folder.
