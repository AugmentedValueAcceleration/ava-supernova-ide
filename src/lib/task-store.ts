// Local-first task store for the IDE.
//
// Personal tasks live in the SAME files @ava/core's TaskManager owns and the
// extension reads: the global store at
// ~/.ava/users/<id>/tasks/tasks.json (or ~/.ava/tasks/tasks.json with no
// account) and the per-workspace store at <workspace>/.ava/tasks.json. Tasks
// work with NO account, NO key and NO connection, and never leave the machine.
//
// READS come straight from the files (fast, and harmless). WRITES go to core
// (30 Nov 2026): the sidecar when it is running, otherwise a one-shot job —
// the same TaskManager code the extension and Ava use, under the shared lock,
// saved atomically. This file used to write them itself: a file that failed to
// parse was read as empty and saved that way, and a write could land on top of
// one Ava made a moment before.
//
// Store shape matches @ava/core's TaskManager: { version, lastModified, entries[] }.
// The global store lives in a dedicated tasks/ subfolder (mirrors creative/) so
// the panel's "Open save folder" button has a clean target.

import { readTextFile, writeTextFile, mkdir, remove, BaseDirectory } from '@tauri-apps/plugin-fs';
import { getSidecar, type SidecarEvent } from './sidecar';
import { runOneshot } from './oneshot';
import { join, homeDir } from '@tauri-apps/api/path';
import { dataRoot } from './data-root';

/** A subtask within a task. */
export interface LocalSubtask { id: string; title: string; done: boolean }

/** Where a task came from — provenance. */
export interface LocalTaskContext { kind: 'chat' | 'file' | 'plan' | 'lesson' | 'other'; ref: string; label?: string }

/** A task entry — the subset of @ava/core's TaskEntry the IDE touches. */
export interface LocalTask {
  id: string;
  title: string;
  description?: string;
  priority: string;
  status: string;
  dueDate?: string;
  dueTime?: string;
  category: string;
  source: string;
  project: string;
  recurrence: string;
  subtasks: LocalSubtask[];
  reminderLead?: number;
  reminderFiredAt?: string;
  context?: LocalTaskContext;
  /** Memory's id for the project, on a project's tasks only. */
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** Input for a manually created task from the panel quick-add. */
export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: string;
  category?: string;
  due_date?: string;
  due_time?: string;
  recurrence?: string;
  reminder_lead?: number;
  subtasks?: string[];
}

/** Fields the detail editor can change. */
export interface UpdateTaskInput {
  title?: string;
  description?: string;
  priority?: string;
  category?: string;
  due_date?: string;
  due_time?: string;
  recurrence?: string;
  reminder_lead?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The open workspace folder, or null when none is open (global-only). */
/** The open project's folder name, or null with none open (for the Project / Personal switch). */
export function openProjectName(): string | null {
  const f = projectFolder();
  return f ? (f.split(/[/\\]/).filter(Boolean).pop() || null) : null;
}

function projectFolder(): string | null {
  try {
    const f = localStorage.getItem('ava-ide-project-folder');
    return f && f !== '.' ? f : null;
  } catch {
    return null;
  }
}

function parseEntries(raw: string): LocalTask[] {
  try {
    const store = JSON.parse(raw);
    return Array.isArray(store?.entries) ? store.entries : [];
  } catch {
    return [];
  }
}

// ── Global store (~/.ava/users/<id>/tasks/tasks.json) ───────────────────────

/** Home-relative path to the global task file. */
async function globalRel(): Promise<string> {
  return `${await dataRoot()}/tasks/tasks.json`;
}

/** One-time move of a legacy flat <root>/tasks.json into <root>/tasks/. */
async function migrateGlobal(): Promise<void> {
  const root = await dataRoot();
  const oldRel = `${root}/tasks.json`;
  const newRel = `${root}/tasks/tasks.json`;
  try {
    const raw = await readTextFile(oldRel, { baseDir: BaseDirectory.Home });
    // Old file exists. Only move if the new one isn't there yet.
    try {
      await readTextFile(newRel, { baseDir: BaseDirectory.Home });
      return; // new already exists — leave the old one
    } catch { /* new missing — proceed */ }
    await mkdir(`${root}/tasks`, { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
    await writeTextFile(newRel, raw, { baseDir: BaseDirectory.Home });
    await remove(oldRel, { baseDir: BaseDirectory.Home }).catch(() => {});
  } catch { /* no legacy file — nothing to migrate */ }
}

async function readGlobal(): Promise<LocalTask[]> {
  await migrateGlobal();
  try {
    return parseEntries(await readTextFile(await globalRel(), { baseDir: BaseDirectory.Home }));
  } catch {
    return [];
  }
}

// ── Project store (in Ava's home, under memory's id for the project) ───────
//
// Since 30 Nov 2026 a project's tasks live at ~/.ava/tasks/projects/<id>/,
// keyed by the id memory gives the project, not in <workspace>/.ava. Core
// knows the id (and folds an old .ava/tasks.json in the first time), so the
// path is asked for once per folder and remembered.

const projectPaths = new Map<string, Promise<string | null>>();

async function projectStorePath(): Promise<string | null> {
  const folder = projectFolder();
  if (!folder) return null;
  let p = projectPaths.get(folder);
  if (!p) {
    p = taskOp<{ project: string | null }>('where')
      .then(r => r.project)
      .catch(() => { projectPaths.delete(folder); return null; });
    projectPaths.set(folder, p);
  }
  return p;
}

async function readProject(): Promise<LocalTask[]> {
  const path = await projectStorePath();
  if (!path) return [];
  try {
    return parseEntries(await readTextFile(path));
  } catch {
    return [];
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

/** All non-archived tasks from both stores (global + workspace). Local-first:
 *  returns [] (not an error) when the files are missing or unreadable. */
export async function readLocalTasks(): Promise<LocalTask[]> {
  const [g, p] = await Promise.all([readGlobal(), readProject()]);
  return [...g, ...p].filter(t => t.status !== 'archived');
}

let nextRequest = 0;

/** One task operation, run by core. Rejects with core's own words on failure. */
async function taskOp<T = unknown>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  await dataRoot(); // the account-era merge finishes before anything is written
  const full = { ...args, projectRoot: projectFolder() };
  const sc = getSidecar();
  if (!sc.isReady) {
    const r = await runOneshot<{ result: T }>({ cmd: 'tasks', op, args: full }, 30_000);
    return r.result;
  }
  const requestId = `task-${Date.now()}-${nextRequest++}`;
  return new Promise<T>((resolve, reject) => {
    const handler = (e: SidecarEvent) => {
      const m = e as unknown as { event: string; requestId?: string; ok?: boolean; result?: T; error?: string };
      if (m.event !== 'tasks_result' || m.requestId !== requestId) return;
      sc.offAny(handler);
      clearTimeout(timer);
      if (m.ok) resolve(m.result as T);
      else reject(new Error(m.error || 'The task could not be saved.'));
    };
    const timer = setTimeout(() => { sc.offAny(handler); reject(new Error('The task list did not answer.')); }, 20_000);
    sc.onAny(handler);
    void sc.tasks(requestId, op, full).catch((err: unknown) => { sc.offAny(handler); clearTimeout(timer); reject(err); });
  });
}

/** Create a task. In the workspace's list when a folder is open, else the
 *  personal list. Always source 'user'. */
export async function createLocalTask(input: CreateTaskInput, opts: { personal?: boolean } = {}): Promise<void> {
  await taskOp('create', { input, ...(opts.personal ? { personal: true } : {}) });
}

/** Toggle a task done/undone (a repeating task makes its next one). */
export async function toggleLocalTask(id: string): Promise<void> {
  await taskOp('toggle', { id });
}

/** Toggle one subtask's done state. */
export async function toggleLocalSubtask(taskId: string, subtaskId: string): Promise<void> {
  await taskOp('toggle_step', { id: taskId, stepId: subtaskId });
}

/** Apply detail-editor changes. Moving the due date/time re-arms the reminder. */
export async function updateLocalTask(id: string, u: UpdateTaskInput): Promise<void> {
  await taskOp('update', { id, input: u });
}

/**
 * Archive a task — the store's form of "delete".
 *
 * There is deliberately no hard delete. readLocalTasks() filters archived
 * entries out, so this disappears from every view exactly as a delete would,
 * while the row stays in a JSON file the operator can open and recover from.
 * A task may be something Ava is part-way through; losing it outright to a
 * misclick is a worse outcome than a file that needs tidying.
 */
export async function archiveLocalTask(id: string): Promise<void> {
  await taskOp('archive', { id });
}

// ── Reminders (webview-side scheduler reads/writes these) ────────────────────

/** Wall-clock fire time (epoch ms) for a task's reminder, or null. Date-only
 *  tasks default to 09:00 local. Mirrors @ava/core's reminderFireTimeMs. */
export function localReminderFireMs(t: LocalTask): number | null {
  if (t.reminderLead === undefined || t.reminderLead < 0 || !t.dueDate) return null;
  const time = t.dueTime && /^\d{2}:\d{2}$/.test(t.dueTime) ? t.dueTime : '09:00';
  const dueMs = new Date(`${t.dueDate}T${time}:00`).getTime();
  if (Number.isNaN(dueMs)) return null;
  return dueMs - t.reminderLead * 60_000;
}

/** Reminders due to fire now and not yet fired (caps catch-up at 24h). A read: from the files. */
export async function getDueLocalReminders(nowMs: number = Date.now()): Promise<LocalTask[]> {
  const all = await readLocalTasks();
  const DAY = 24 * 60 * 60_000;
  return all.filter(t => {
    if (t.status === 'done' || t.reminderFiredAt) return false;
    const fire = localReminderFireMs(t);
    if (fire === null || nowMs < fire) return false;
    const time = t.dueTime && /^\d{2}:\d{2}$/.test(t.dueTime) ? t.dueTime : '09:00';
    const dueMs = new Date(`${t.dueDate}T${time}:00`).getTime();
    return !Number.isNaN(dueMs) && nowMs <= dueMs + DAY;
  });
}

/** Stamp a task's reminder as fired (dedupe). */
export async function markLocalReminderFired(id: string): Promise<void> {
  await taskOp('reminder_fired', { id });
}

/**
 * Call `onChange` when the task files change — Ava, the extension, another
 * screen (the sidecar's `tasks_changed`). Returns the function that stops it.
 */
export function onTasksChanged(onChange: () => void): () => void {
  const sc = getSidecar();
  const handler = (e: SidecarEvent) => {
    if ((e as unknown as { event: string }).event === 'tasks_changed') onChange();
  };
  sc.onAny(handler);
  return () => sc.offAny(handler);
}

/** Absolute path to the tasks folder (for the open-folder button). */
export async function tasksFolderPath(): Promise<string> {
  return join(await homeDir(), `${await dataRoot()}/tasks`);
}
