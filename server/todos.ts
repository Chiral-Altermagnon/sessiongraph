import type { TodoItem } from '@sessiongraph/core/types';

/**
 * Recorded todo/plan tools, by harness. Each call's input is the list it wrote;
 * `merge` calls update earlier items by ID instead of replacing the list.
 */
const TODO_TOOLS = new Set(['todowrite', 'todo_write', 'write_todos', 'update_plan', 'update_todo_list', 'manage_todo_list']);
export const isTodoTool = (name: string) => TODO_TOOLS.has(name.toLowerCase().replace(/^mcp__\w+__/, ''));

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** Harness statuses mapped onto one vocabulary; unknown values are kept as recorded. */
export function todoStatus(value: unknown) {
  const status = (text(value) || 'pending').toLowerCase().replace(/[\s-]+/g, '_');
  return ({ todo: 'pending', not_started: 'pending', open: 'pending', inprogress: 'in_progress', in_progress: 'in_progress', active: 'in_progress', doing: 'in_progress',
    done: 'completed', complete: 'completed', completed: 'completed', canceled: 'cancelled', cancelled: 'cancelled' } as Record<string, string>)[status] || status;
}

/** Roo/Kilo/Cline write a Markdown checklist: `[ ]`, `[-]` in progress, `[x]` done. */
function checklist(value: string): TodoItem[] {
  return value.split('\n').flatMap((line) => {
    const match = /^\s*(?:[-*]\s*)?\[([ xX-])\]\s*(.+?)\s*$/.exec(line);
    return match ? [{ content: match[2], status: match[1] === ' ' ? 'pending' : match[1] === '-' ? 'in_progress' : 'completed' }] : [];
  });
}

function parse(input: string | undefined): unknown {
  let value: unknown = input;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) { try { value = JSON.parse(value); } catch { return value; } }
  return value;
}

/** The list a todo tool call recorded, or undefined when its input is not a recognized list. */
export function todoInput(input: string | undefined): { items: TodoItem[]; merge: boolean } | undefined {
  const value = parse(input);
  if (typeof value === 'string') { const items = checklist(value); return items.length ? { items, merge: false } : undefined; }
  const args = object(value);
  if (!args) return undefined;
  const list = args.todos ?? args.plan ?? args.todoList ?? args.todo_list ?? args.items;
  if (typeof list === 'string') { const items = checklist(list); return items.length ? { items, merge: false } : undefined; }
  if (!Array.isArray(list)) return undefined;
  const items = list.flatMap((entry): TodoItem[] => {
    const item = object(entry);
    if (!item) return typeof entry === 'string' && entry.trim() ? [{ content: entry.trim(), status: 'pending' }] : [];
    const content = text(item.content) ?? text(item.step) ?? text(item.description) ?? text(item.title) ?? text(item.text) ?? text(item.task);
    if (!content) return [];
    const todo: TodoItem = { content, status: todoStatus(item.status ?? (item.completed === true ? 'completed' : undefined)) };
    const priority = text(item.priority), id = text(item.id) ?? (typeof item.id === 'number' ? String(item.id) : undefined);
    if (priority) todo.priority = priority;
    if (id) todo.id = id;
    return [todo];
  });
  return { items, merge: args.merge === true };
}

/** Apply a recorded update: replace the list, or merge items by ID onto the previous list. */
export function applyTodos(previous: TodoItem[], update: { items: TodoItem[]; merge: boolean }) {
  if (!update.merge) return update.items;
  const next = previous.map((item) => ({ ...item }));
  for (const item of update.items) {
    const index = item.id ? next.findIndex((existing) => existing.id === item.id) : -1;
    if (index >= 0) next[index] = { ...next[index], ...item }; else next.push(item);
  }
  return next;
}
