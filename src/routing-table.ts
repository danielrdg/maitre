import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath, readJson } from './config.js';
import { TASK_TYPES, isTaskType, type TaskType } from './task-types.js';
import { safeLine } from './text.js';

export type RouteModel = 'haiku' | 'sonnet' | 'opus';
export const MODELS: readonly RouteModel[] = ['haiku', 'sonnet', 'opus'];
export const DEFAULT_MODEL: RouteModel = 'sonnet';
export const ROUTING_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'routing.json');

export type ModelTable = Record<TaskType, RouteModel>;

export interface EffectiveTable {
  table: ModelTable;
  sources: Record<TaskType, 'file' | 'override'>;
  warnings: string[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isModel = (x: unknown): x is RouteModel => typeof x === 'string' && (MODELS as readonly string[]).includes(x);
const shown = (key: string): string => Array.from(safeLine(key)).slice(0, 40).join('');

export function effectiveTable(file: unknown, config: unknown): EffectiveTable {
  if (!isObject(file)) throw new Error(`${ROUTING_FILE} is missing or not an object`);
  const table = {} as ModelTable;
  const sources = {} as Record<TaskType, 'file' | 'override'>;
  for (const t of TASK_TYPES) {
    const m = Object.hasOwn(file, t) ? file[t] : undefined;
    table[t] = isModel(m) ? m : DEFAULT_MODEL;
    sources[t] = 'file';
  }
  const warnings: string[] = [];
  const routing = isObject(config) ? config.routing : undefined;
  if (routing === undefined) return { table, sources, warnings };
  if (!isObject(routing)) {
    warnings.push('config: routing must be an object; the routing override is ignored');
    return { table, sources, warnings };
  }
  const models = routing.models;
  if (models === undefined) return { table, sources, warnings };
  if (!isObject(models)) {
    warnings.push('config: routing.models must be an object; the routing override is ignored');
    return { table, sources, warnings };
  }
  for (const [key, value] of Object.entries(models)) {
    if (!isTaskType(key)) warnings.push(`config: routing.models.${shown(key)} is not a task type; ignoring it`);
    else if (!isModel(value)) warnings.push(`config: routing.models.${shown(key)} must be haiku, sonnet or opus; ignoring it`);
    else {
      table[key] = value;
      sources[key] = 'override';
    }
  }
  return { table, sources, warnings };
}

export function loadTable(env: NodeJS.ProcessEnv = process.env): EffectiveTable {
  const file = readJson(ROUTING_FILE);
  let config: unknown;
  let unreadable = false;
  try {
    config = readJson(configPath(env));
  } catch {
    unreadable = true;
  }
  const out = effectiveTable(file, config);
  if (unreadable) out.warnings.unshift('config: config.json is unreadable; the routing override is ignored');
  return out;
}

export function modelFor(taskType: string, table?: ModelTable): RouteModel {
  if (table !== undefined) return isTaskType(taskType) ? table[taskType] : DEFAULT_MODEL;
  const map = readJson(ROUTING_FILE);
  if (!isObject(map)) throw new Error(`${ROUTING_FILE} is missing or not an object`);
  const model = Object.hasOwn(map, taskType) ? map[taskType] : undefined;
  return isModel(model) ? model : DEFAULT_MODEL;
}
