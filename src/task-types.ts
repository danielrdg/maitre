export const TASK_TYPES = ['simple', 'explore', 'change', 'build', 'decide'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export function isTaskType(x: unknown): x is TaskType {
  return typeof x === 'string' && (TASK_TYPES as readonly string[]).includes(x);
}
