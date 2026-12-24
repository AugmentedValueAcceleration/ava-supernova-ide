// Local-first learning store for the IDE.
//
// Personal learning (the user's curriculums + their progress) lives in
// ~/.ava/learning.json — the SAME file the CLI and the extension use, the same
// one @ava/core reads + writes. The IDE reads and writes it directly via the
// Tauri fs plugin (mirroring shared-config.ts for config.json), so learning
// works with NO account and NO connection. It never leaves the machine.
//
// The curated *library catalogue* (/learning/library) stays remote on purpose:
// that's a catalogue you browse and fork from, not your own data. Forking
// copies a course into this local store.

import { readTextFile, writeTextFile, mkdir, BaseDirectory } from '@tauri-apps/plugin-fs';
import { finishLesson, recordStep, recordWarmUp, takeUpCourse, type WarmUpItem } from '@ava/core/learning';
import { dataRoot } from './data-root';

// Account-scoped path — ~/.ava/users/<id>/learning.json when signed in (the SAME
// file the extension + @ava/core write), ~/.ava/learning.json for BYOK/no-account.
// Previously this read the flat ~/.ava/learning.json, so a signed-in user's
// courses (written to the scoped dir by Ava) never showed up in the IDE.
const learningPath = async (): Promise<string> => `${await dataRoot()}/learning.json`;

// The store is loosely typed — it's the same JSON @ava/core owns; we only
// touch the fields the player needs.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Read the user's curriculums from the local store. Local-first: returns an
 *  empty list (not an error) when the file is missing or unreadable. */
export async function readLocalLearning(): Promise<any[]> {
  try {
    const raw = await readTextFile(await learningPath(), { baseDir: BaseDirectory.Home });
    const store = JSON.parse(raw);
    return Array.isArray(store?.curriculums) ? store.curriculums : [];
  } catch {
    return [];
  }
}

/** Read the whole local store (curriculums + streaks) — what deriveProgression
 *  needs. Local-first: returns an empty-but-valid store when missing/unreadable. */
export async function readLocalLearningStore(): Promise<any> {
  try {
    const store = JSON.parse(await readTextFile(await learningPath(), { baseDir: BaseDirectory.Home }));
    if (!Array.isArray(store?.curriculums)) store.curriculums = [];
    if (!store.streaks) store.streaks = { current: 0, longest: 0, lastActiveDate: null };
    return store;
  } catch {
    return { curriculums: [], streaks: { current: 0, longest: 0, lastActiveDate: null } };
  }
}

/** Persist the curriculums array back to the local store, preserving any other
 *  top-level fields (streaks etc.) @ava/core keeps there. */
async function writeLocalCurriculums(curriculums: any[]): Promise<void> {
  const path = await learningPath();
  let store: any = { curriculums: [] };
  try {
    store = JSON.parse(await readTextFile(path, { baseDir: BaseDirectory.Home }));
  } catch { /* fresh store */ }
  store.curriculums = curriculums;
  await mkdir(await dataRoot(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  await writeTextFile(path, JSON.stringify(store, null, 2), { baseDir: BaseDirectory.Home });
}

/** Set ONE course active (what Ava teaches in the Learning room); demote any
 *  other active course to 'paused'. Completed courses are never touched. Returns
 *  the updated curriculums so the UI can re-derive the active course + thread.
 *  Mirrors the extension's setActiveCourse + the core learning_teach set_active. */
export async function setActiveCourse(id: string): Promise<any[]> {
  try {
    const curriculums = await readLocalLearning();
    for (const c of curriculums) {
      const cid = c?.id || c?._id;
      if (cid === id) {
        if (c.status !== 'completed') c.status = 'active';
      } else if (c.status === 'active') {
        c.status = 'paused';
      }
    }
    await writeLocalCurriculums(curriculums);
    return curriculums;
  } catch {
    return [];
  }
}

/** Delete a course from the local store. Returns the updated curriculums so the
 *  UI can drop it without a re-read. Writes to the same file the
 *  extension uses, so a delete here is reflected everywhere. */
export async function deleteCourse(id: string): Promise<any[]> {
  try {
    const curriculums = (await readLocalLearning()).filter((c) => (c?.id || c?._id) !== id);
    await writeLocalCurriculums(curriculums);
    return curriculums;
  } catch {
    return [];
  }
}

/** Add a fully-built curriculum to the local store (used by the library fork —
 *  local-first, no account needed). New course goes to the top. Returns the
 *  updated curriculums so the UI can show it without a re-read. */
export async function addLocalCourse(curriculum: any, intent: 'start' | 'save'): Promise<{ began: boolean; firstLesson: string | null }> {
  return inTurn(async () => {
    const taken = takeUpCourse<any>(await readLocalLearning(), curriculum, intent);
    await writeLocalCurriculums(taken.curriculums);
    return { began: taken.began, firstLesson: taken.firstLesson };
  });
}

function locateLesson(curriculums: any[], curriculumId: string, lessonId: string): any {
  const curr = curriculums.find((c) => c?.id === curriculumId);
  for (const mod of curr?.modules ?? []) {
    const lesson = (mod.lessons ?? []).find((l: any) => l?.id === lessonId);
    if (lesson) return lesson;
  }
  return null;
}

// One write at a time. The player saves the last step and the finished lesson
// back to back, and two read-change-write passes over one file at once lose
// whichever finishes first.
let writes: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = writes.then(job, job);
  writes = run.catch(() => {});
  return run;
}

/** Save one interactive step's progress (status + the learner's last answer) to
 *  the local store, so returning resumes and @ava/core sees it next turn. */
export async function saveStepProgress(
  curriculumId: string,
  lessonId: string,
  stepId: string,
  status: 'attempted' | 'mastered',
  lastAttempt: string | null,
  goes?: number,
): Promise<any[]> {
  return inTurn(async () => {
    try {
      const curriculums = await readLocalLearning();
      const lesson = locateLesson(curriculums, curriculumId, lessonId);
      if (!lesson || !recordStep(lesson, stepId, status, lastAttempt, goes)) return [];
      await writeLocalCurriculums(curriculums);
      return curriculums;
    } catch { return []; } // best-effort: never block the lesson
  });
}

/** Record one warm-up answer on the finished lesson its question came from. */
export async function saveWarmUpAnswer(
  curriculumId: string, items: WarmUpItem[], index: number, result: 'attempted' | 'mastered', answer: string | null,
): Promise<any[]> {
  return inTurn(async () => {
    try {
      const curriculums = await readLocalLearning();
      const curr = curriculums.find((c) => c?.id === curriculumId);
      if (!curr || !recordWarmUp(curr, items, index, result, answer)) return [];
      await writeLocalCurriculums(curriculums);
      return curriculums;
    } catch { return []; } // best-effort: never block the lesson
  });
}

/** Mark a lesson complete + recompute progress in the local store. Returns the
 *  updated curriculums so the UI can refresh its bars + ticks. */
/**
 * @param score — the share of steps MASTERED, not a participation mark. Null
 *   when none of its steps could be marked.
 * @param minutes — what the player measured. Nothing else measures it:
 *   core's trackTime needs `started_at`, which only the Ava-taught path
 *   sets, so a course done entirely in the player showed 0 hours on its
 *   certificate.
 */
export async function saveLessonComplete(
  curriculumId: string,
  lessonId: string,
  score: number | null,
  minutes?: number,
): Promise<any[]> {
  return inTurn(async () => {
    try {
      const curriculums = await readLocalLearning();
      const curr = curriculums.find((c) => c?.id === curriculumId);
      const lesson = locateLesson(curriculums, curriculumId, lessonId);
      if (!curr || !lesson) return curriculums;
      finishLesson(curr, lesson, { score, minutes });
      await writeLocalCurriculums(curriculums);
      return curriculums;
    } catch { return []; }
  });
}
