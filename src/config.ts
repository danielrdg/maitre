import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { maitreHome } from './paths.js';

// In the order new floors pick them.
export const THEME_IDS = ['casino', 'deco', 'tiki', 'karaoke', 'garden', 'hall'] as const;
export type ThemeId = (typeof THEME_IDS)[number];

export function isThemeId(x: unknown): x is ThemeId {
  return typeof x === 'string' && (THEME_IDS as readonly string[]).includes(x);
}

// The pass: `skill` is the project's verify skill, relative to the repository root. passSettings() validates the rest.
export interface PassConfig {
  skill?: string;
  verifyMinutes?: number;
  enabled?: boolean;
  autoMerge?: boolean;
  maxRounds?: number;
  holdPaths?: string[];
  // Run in the verifier's worktree with the run folder as its argument, whenever a run ends.
  cleanup?: string;
  // Added to the verifier's environment.
  env?: Record<string, string>;
}

export interface ProjectOverride {
  base?: string;
  branchPrefix?: string;
  theme?: string;
  pass?: PassConfig;
  // `maitre correct`: skipBots drops review comments from logins ending in [bot].
  correct?: { skipBots?: boolean };
}

export type UiLang = 'en' | 'pt-BR';

// `pt`, `pt_BR` and `pt-br` are how people write it.
export function asUiLang(x: unknown): UiLang | undefined {
  if (x === 'en') return 'en';
  return typeof x === 'string' && /^pt([-_]br)?$/i.test(x) ? 'pt-BR' : undefined;
}

export interface MaitreConfig {
  roots: string[];
  projects: Record<string, ProjectOverride>;
  lang?: UiLang;
  capacity?: number;
  // Folders the roots scan leaves out; excludedFolders() validates it.
  exclude?: string[];
  janitor?: { idleHours?: number; intervalMinutes?: number };
  vault?: string;
  seat?: { releaseMinutes?: number; minFreeGb?: number; maxPressure?: number };
  pr?: { autoWake?: boolean; danceMinutes?: number; pollMinutes?: number };
  // A cap on verifier runs at once, across all projects.
  pass?: { verifiers?: number; tellMinutes?: number; gateWaitMinutes?: number; minFreeGb?: number };
  [key: string]: unknown;
}

const KNOWN_KEYS = new Set(['roots', 'projects', 'lang', 'exclude', 'capacity', 'janitor', 'vault', 'seat', 'pr', 'pass']);

export interface Settings {
  capacity: number;
  idleMs: number;
  intervalMs: number;
  vault: string;
  releaseMs: number;
  // Unset: 15% of RAM, at most 4 GB.
  seatMinFreeGb: number | undefined;
  seatMaxPressure: number;
  autoWake: boolean;
  danceMs: number;
  pollMs: number;
  verifiers: number;
  tellMs: number;
  gateWaitMs: number;
  minFreeGb: number;
  warnings: string[];
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`cannot read ${path}: ${(err as Error).message}`);
  }
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'config.json');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MaitreConfig {
  const raw = readJson(configPath(env)) as Partial<MaitreConfig> | undefined;
  const roots = Array.isArray(raw?.roots) ? raw.roots.filter((r): r is string => typeof r === 'string') : [];
  const projects = raw?.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : {};
  // fromEntries defines own properties, so a "__proto__" key stays data instead of setting the prototype.
  const extras = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN_KEYS.has(k))) : {};
  const cfg: MaitreConfig = { ...extras, roots, projects };
  // Kept as written, valid or not: settings() validates and warns, and a save must not drop what the user typed.
  // An unknown lang stays too; uiLang() warns about it.
  if (raw?.lang !== undefined) cfg.lang = asUiLang(raw.lang) ?? raw.lang;
  if (raw?.exclude !== undefined) cfg.exclude = raw.exclude;
  if (raw?.capacity !== undefined) cfg.capacity = raw.capacity;
  if (raw?.janitor !== undefined) cfg.janitor = raw.janitor;
  if (raw?.vault !== undefined) cfg.vault = raw.vault;
  if (raw?.seat !== undefined) cfg.seat = raw.seat;
  if (raw?.pr !== undefined) cfg.pr = raw.pr;
  if (raw?.pass !== undefined) cfg.pass = raw.pass;
  return cfg;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

// What each setting is when config.json leaves it out (or cannot be read, for callers that go on without it).
export const DEFAULTS = { capacity: 6, idleHours: 4, intervalMinutes: 5, releaseMinutes: 30, danceMinutes: 3, pollMinutes: 2, verifiers: 1, maxRounds: 2, tellMinutes: 30, gateWaitMinutes: 60, minFreeGb: 15, maxPressure: 20 } as const;

export function settings(env: NodeJS.ProcessEnv = process.env): Settings {
  const cfg = loadConfig(env);
  const warnings: string[] = [];
  const pick = <T>(name: string, v: unknown, ok: (x: unknown) => x is T, fallback: T, want: string): T => {
    if (v === undefined) return fallback;
    if (ok(v)) return v;
    warnings.push(`config: ${name} must be ${want}; using ${String(fallback)}`);
    return fallback;
  };
  const positive = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;
  const janitor = cfg.janitor !== null && typeof cfg.janitor === 'object' && !Array.isArray(cfg.janitor) ? cfg.janitor : {};
  if (cfg.janitor !== undefined && janitor !== cfg.janitor) warnings.push('config: janitor must be an object; using the defaults');
  const section = (name: 'seat' | 'pr' | 'pass', v: unknown): Record<string, unknown> => {
    if (v === undefined) return {};
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    warnings.push(`config: ${name} must be an object; using the defaults`);
    return {};
  };
  const seat = section('seat', cfg.seat);
  const pr = section('pr', cfg.pr);
  const pass = section('pass', cfg.pass);
  const capacity = pick('capacity', cfg.capacity, (x): x is number => Number.isInteger(x) && (x as number) >= 1, DEFAULTS.capacity, 'an integer of at least 1');
  const idleHours = pick('janitor.idleHours', janitor.idleHours, positive, DEFAULTS.idleHours, 'a number above 0');
  const intervalMinutes = pick('janitor.intervalMinutes', janitor.intervalMinutes, positive, DEFAULTS.intervalMinutes, 'a number above 0');
  const vault = pick('vault', cfg.vault, (x): x is string => typeof x === 'string' && isAbsolute(x), join(maitreHome(env), 'memory'), 'an absolute path');
  const releaseMinutes = pick('seat.releaseMinutes', seat.releaseMinutes, positive, DEFAULTS.releaseMinutes, 'a number above 0');
  const atLeast0 = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const seatMinFreeGb = pick<number | undefined>('seat.minFreeGb', seat.minFreeGb, atLeast0, undefined, 'a number of at least 0');
  const seatMaxPressure = pick<number>('seat.maxPressure', seat.maxPressure, atLeast0, DEFAULTS.maxPressure, 'a number of at least 0');
  const autoWake = pick('pr.autoWake', pr.autoWake, (x): x is boolean => typeof x === 'boolean', false, 'true or false');
  const danceMinutes = pick('pr.danceMinutes', pr.danceMinutes, positive, DEFAULTS.danceMinutes, 'a number above 0');
  const pollMinutes = pick('pr.pollMinutes', pr.pollMinutes, positive, DEFAULTS.pollMinutes, 'a number above 0');
  const verifiers = pick('pass.verifiers', pass.verifiers, (x): x is number => Number.isInteger(x) && (x as number) >= 1, DEFAULTS.verifiers, 'an integer of at least 1');
  const tellMinutes = pick('pass.tellMinutes', pass.tellMinutes, positive, DEFAULTS.tellMinutes, 'a number above 0');
  const gateWaitMinutes = pick('pass.gateWaitMinutes', pass.gateWaitMinutes, positive, DEFAULTS.gateWaitMinutes, 'a number above 0');
  const minFreeGb = pick('pass.minFreeGb', pass.minFreeGb, (x): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0, DEFAULTS.minFreeGb, 'a number of at least 0');
  return {
    capacity,
    idleMs: idleHours * HOUR_MS,
    intervalMs: intervalMinutes * MINUTE_MS,
    vault,
    releaseMs: releaseMinutes * MINUTE_MS,
    seatMinFreeGb,
    seatMaxPressure,
    autoWake,
    danceMs: danceMinutes * MINUTE_MS,
    pollMs: pollMinutes * MINUTE_MS,
    verifiers,
    tellMs: tellMinutes * MINUTE_MS,
    gateWaitMs: gateWaitMinutes * MINUTE_MS,
    minFreeGb,
    warnings,
  };
}

export function saveConfig(cfg: MaitreConfig, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(configPath(env), cfg);
}

// `exclude`, as absolute paths with `~/` expanded; anything else is told and ignored.
export function excludedFolders(cfg: MaitreConfig, env: NodeJS.ProcessEnv = process.env): { folders: string[]; warnings: string[] } {
  const raw: unknown = cfg.exclude;
  if (raw === undefined) return { folders: [], warnings: [] };
  if (!Array.isArray(raw)) return { folders: [], warnings: ['config: exclude must be a list of folders; ignoring it'] };
  const home = env.HOME || homedir();
  const folders: string[] = [];
  const warnings: string[] = [];
  for (const entry of raw as unknown[]) {
    const path = typeof entry !== 'string' ? '' : entry === '~' ? home : entry.startsWith('~/') ? join(home, entry.slice(2)) : entry;
    if (isAbsolute(path)) folders.push(resolve(path));
    else warnings.push(`config: exclude entry ${JSON.stringify(entry)} must be an absolute path or start with ~/; ignoring it`);
  }
  return { folders, warnings };
}

// projects.<name>.theme, kept only when it is one of the six; anything else is told and ignored.
export function themeOverrides(cfg: MaitreConfig): { themes: Map<string, ThemeId>; warnings: string[] } {
  const themes = new Map<string, ThemeId>();
  const warnings: string[] = [];
  for (const [name, o] of Object.entries(cfg.projects)) {
    const theme: unknown = typeof o === 'object' && o !== null && !Array.isArray(o) ? o.theme : undefined;
    if (theme === undefined) continue;
    if (isThemeId(theme)) themes.set(name, theme);
    else warnings.push(`config: projects.${name}.theme must be one of ${THEME_IDS.join(', ')}; ignoring it`);
  }
  return { themes, warnings };
}

export interface PassSettings {
  enabled: boolean;
  autoMerge: boolean;
  maxRounds: number;
  holdPaths: string[];
}

// projects.<name>.pass, validated: a wrong value is told and its default used.
export function passSettings(cfg: MaitreConfig, project: string): { pass: PassSettings; warnings: string[] } {
  const warnings: string[] = [];
  const o = Object.hasOwn(cfg.projects, project) ? (cfg.projects[project] as unknown) : undefined;
  const raw: unknown = typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as ProjectOverride).pass : undefined;
  let p: Record<string, unknown> = {};
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) p = raw as Record<string, unknown>;
  else if (raw !== undefined) warnings.push(`config: projects.${project}.pass must be an object; using the defaults`);
  const pick = <T>(name: string, ok: (x: unknown) => boolean, fallback: T, want: string): T => {
    const v = p[name];
    if (v === undefined) return fallback;
    if (ok(v)) return v as T;
    warnings.push(`config: projects.${project}.pass.${name} must be ${want}; using ${JSON.stringify(fallback)}`);
    return fallback;
  };
  const bool = (x: unknown) => typeof x === 'boolean';
  return {
    pass: {
      enabled: pick('enabled', bool, false, 'true or false'),
      autoMerge: pick('autoMerge', bool, false, 'true or false'),
      maxRounds: pick('maxRounds', (x) => Number.isInteger(x) && (x as number) >= 0, DEFAULTS.maxRounds as number, 'an integer of at least 0'),
      holdPaths: pick<string[]>('holdPaths', (x) => Array.isArray(x) && x.every((g) => typeof g === 'string' && g !== ''), [], 'a list of globs'),
    },
    warnings,
  };
}

// projects.<name>.correct, validated like passSettings.
export function correctSettings(cfg: MaitreConfig, project: string): { skipBots: boolean; warnings: string[] } {
  const o = Object.hasOwn(cfg.projects, project) ? (cfg.projects[project] as unknown) : undefined;
  const raw: unknown = typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as ProjectOverride).correct : undefined;
  if (raw === undefined) return { skipBots: false, warnings: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { skipBots: false, warnings: [`config: projects.${project}.correct must be an object; using the defaults`] };
  const v = (raw as Record<string, unknown>).skipBots;
  if (v === undefined || typeof v === 'boolean') return { skipBots: v === true, warnings: [] };
  return { skipBots: false, warnings: [`config: projects.${project}.correct.skipBots must be true or false; using false`] };
}
