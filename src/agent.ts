import { delimiter, dirname } from 'node:path';
import { cleanEnv } from './env.js';
import { writeHookSettings } from './hook-settings.js';
import { maitreHome, roomSlug, MAITRE_BIN } from './paths.js';

export interface AgentLaunch {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface AgentAdapter {
  id: string;
  launch(room: { name: string; env: NodeJS.ProcessEnv }, model: string | undefined, brief: string | undefined, extra: string[]): AgentLaunch;
  cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  notFoundMessage: string;
}

const BIN_DIR = dirname(MAITRE_BIN);

export const ROOM_PROMPT =
  'You are running inside a maître room. When you start waiting on something outside your control (CI, a build, a review bot), run `maitre status waiting "<what>"`. When you resume, run `maitre status working "<what>"`. When your work is done, just stop: maître closes the room by itself once nothing is pending, a merged PR included. Only when a real, named item is still due after that (merge only after 18:00, check that it reached production, wait for the release PR), run `maitre status holding "<the item>" --until <HH:MM> (or --for <2h>)`: maître keeps the room and tells you when the time comes; then do it and run `maitre status working "<what>"`, or finish. Never hold just in case. When you open a pull request, assign it to yourself (`gh pr create --assignee @me`) and add the labels from the repository\'s own list (`gh label list`) that fit the change.';

export const ROOM_AGENTS = JSON.stringify({
  reader: {
    description: 'Reads and searches files to gather facts for the main agent. Use it for any reading or searching that does not need judgment.',
    prompt: 'You read and search files and report exactly what you find, with paths and line numbers. You never edit anything.',
    model: 'haiku',
    tools: ['Read', 'Grep', 'Glob'],
  },
  explorer: {
    description: 'Explores code and documentation to answer a question that needs some reasoning, without changing anything.',
    prompt: 'You explore code and documentation to answer the question you are given, citing paths and line numbers. You never edit anything.',
    model: 'sonnet',
    tools: ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'],
  },
});

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  // The model is not read here: it still arrives as `--model` in `extra`.
  launch({ name, env }, _model, brief, extra) {
    const room = roomSlug(name);
    const home = maitreHome(env);
    const settings = writeHookSettings({ ...env, MAITRE_HOME: home });
    const out: NodeJS.ProcessEnv = { ...claudeAdapter.cleanEnv(env), MAITRE_ROOM: room, MAITRE_HOME: home, MAITRE_RUN_PID: String(process.pid) };
    out.PATH = env.PATH ? `${BIN_DIR}${delimiter}${env.PATH}` : BIN_DIR;
    const args = ['--settings', settings, '--append-system-prompt', ROOM_PROMPT, '--agents', ROOM_AGENTS];
    if (!extra.some((a) => a === '--permission-mode' || a.startsWith('--permission-mode='))) args.push('--permission-mode', 'auto');
    args.push(...extra);
    // A leading dash would be read as an option.
    if (brief !== undefined) args.push(...(brief.startsWith('-') ? ['--', brief] : [brief]));
    return { cmd: 'claude', args, env: out };
  },
  cleanEnv,
  notFoundMessage: '`claude` was not found on PATH; install Claude Code first',
};
