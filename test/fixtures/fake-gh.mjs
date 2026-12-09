#!/usr/bin/env node
// Test double for the `gh` CLI as maître calls it (`gh pr list …`, `gh pr view <url> …`).
// Appends {argv, cwd} as one JSON line to $FAKE_GH_LOG.
// FAKE_GH_EXIT: exit code for every call (non-zero also prints an error).
// FAKE_GH_FAIL: a file of lines; a call with an argument equal to one of them fails (exit 1).
// FAKE_GH_DATA: a JSON file { view: { <url>: pr }, list: { <branch>: [pr] } } read on every call:
//   `pr view <url>` prints view[url] (unknown url: exit 1), `pr list --head <b>` prints list[b] (default [],
//   cut to --limit); with `--repo <r>` and a `repos: { <r>: { <branch>: [pr] } }` entry, that repo's lists.
//   `gone` and `goneRepo` are lists of urls: `pr view` of one prints the real gh error for a deleted pull request
//   or repository to stderr and exits 1.
//   Without it, FAKE_GH_PRS (a JSON file, `[]` when absent) is printed as the answer, or, with
//   FAKE_GH_PRS_BY_REPO (a JSON file { <repo>: [pr] }) and `--repo <r>`, that repo's list.
// `api repos/<o>/<r>/commits/<sha>/pulls` prints FAKE_GH_DATA's `pulls[<sha>]` (default []), or without it the
//   FAKE_GH_PULLS file (`[]` when absent): the REST shape, head.ref, head.sha, head.repo.owner.login.
// FAKE_GH_THEN='["from","to"]': after the call, renames from to to (once: from is gone).
import { appendFileSync, existsSync, readFileSync, renameSync } from 'node:fs';

const argv = process.argv.slice(2);
const log = process.env.FAKE_GH_LOG;
if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd() }) + '\n');

const fail = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};
const exit = Number(process.env.FAKE_GH_EXIT ?? 0);
if (exit !== 0) {
  process.stderr.write('fake gh: failed on purpose\n');
  process.exit(exit);
}
const failFile = process.env.FAKE_GH_FAIL;
if (failFile && existsSync(failFile)) {
  const keys = readFileSync(failFile, 'utf8').split('\n').filter((l) => l !== '');
  if (argv.some((a) => keys.includes(a))) fail('fake gh: failed on purpose');
}

const dataFile = process.env.FAKE_GH_DATA;
if (dataFile) {
  const data = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf8')) : {};
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  if (argv[0] === 'pr' && argv[1] === 'view') {
    const url = argv[2];
    const num = url.split('/').pop();
    const repo = url.split('/').slice(3, 5).join('/');
    if (data.gone?.includes(url)) fail(`GraphQL: Could not resolve to a PullRequest with the number of ${num}. (repository.pullRequest)`);
    if (data.goneRepo?.includes(url)) fail(`GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)`);
    const pr = data.view?.[url];
    if (pr === undefined) fail(`no pull requests found for ${argv[2]}`);
    process.stdout.write(JSON.stringify(pr));
  } else if (argv[0] === 'pr' && argv[1] === 'list') {
    const repo = flag('--repo');
    const lists = repo !== undefined && data.repos?.[repo] !== undefined ? data.repos[repo] : data.list;
    const all = lists?.[flag('--head')] ?? [];
    const limit = flag('--limit');
    process.stdout.write(JSON.stringify(limit === undefined ? all : all.slice(0, Number(limit))));
  } else if (argv[0] === 'api' && /\/commits\/[^/]+\/pulls$/.test(argv[argv.length - 1])) {
    const sha = argv[argv.length - 1].split('/').slice(-2)[0];
    process.stdout.write(JSON.stringify(data.pulls?.[sha] ?? []));
  } else {
    fail(`fake gh: unknown command ${argv.join(' ')}`);
  }
  process.exit(0);
}

const then = process.env.FAKE_GH_THEN;
if (then) {
  const [from, to] = JSON.parse(then);
  if (existsSync(from)) renameSync(from, to);
}
if (argv[0] === 'api' && /\/commits\/[^/]+\/pulls$/.test(argv[argv.length - 1])) {
  const pulls = process.env.FAKE_GH_PULLS;
  process.stdout.write(pulls && existsSync(pulls) ? readFileSync(pulls, 'utf8') : '[]');
  process.exit(0);
}
const byRepo = process.env.FAKE_GH_PRS_BY_REPO;
const repoFlag = argv.indexOf('--repo') === -1 ? undefined : argv[argv.indexOf('--repo') + 1];
if (byRepo && existsSync(byRepo) && repoFlag !== undefined) {
  process.stdout.write(JSON.stringify(JSON.parse(readFileSync(byRepo, 'utf8'))[repoFlag] ?? []));
  process.exit(0);
}
const prs = process.env.FAKE_GH_PRS;
process.stdout.write(prs && existsSync(prs) ? readFileSync(prs, 'utf8') : '[]');
