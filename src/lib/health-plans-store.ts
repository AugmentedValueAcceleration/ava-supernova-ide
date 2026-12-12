// Local-first storage for the IDE's multi-week Health Plans — the
// programs the operator builds on the Planner's Plans tab.
//
// The extension keeps plans in VS Code globalState; the IDE has no such
// store, so each plan is a JSON file under ~/.ava/health/plans/ via
// Tauri fs — the same pattern as the profile / daily plan in
// health-store.ts. Types mirror the extension's HealthPlan shapes.

import { readTextFile, writeTextFile, mkdir, readDir, remove, BaseDirectory } from '@tauri-apps/plugin-fs';
import type { HealthProfile } from './health-store';
// Shared with the extension via core, deliberately: these travel inside the
// plan file, so two surfaces describing the same field differently corrupts
// the record rather than merely disagreeing.
import type { PlanMealMeta, PlanExerciseMeta } from '@ava/core/health/types';
import { dataRoot } from './data-root';
import { getLocale } from './i18n';
import {
  applyCatalogueNames, missingCatalogueSlugs, catalogueNamesUrl, mergeCatalogueNames, emptyCatalogueNames,
  type CatalogueNames,
} from '@ava/core/health/catalogue-names';

// Account-scoped plans dir — ~/.ava/users/<id>/health/plans when signed in (the
// same files the extension writes), ~/.ava/health/plans for BYOK / no-account.
const plansDir = async (): Promise<string> => `${await dataRoot()}/health/plans`;
const planFile = async (id: string): Promise<string> => `${await plansDir()}/${id}.json`;

// ── Types — mirror of the extension's HealthPlan shapes ───────────────

export type HealthPlanType = 'fitness' | 'meal' | 'combined';
export type HealthPlanSource = 'manual' | 'ava';
export type HealthPlanStatus = 'draft' | 'active' | 'completed' | 'archived';

/** A planned training exercise within a plan day. Links to a catalogue
 *  exercise by slug, or stands alone as a custom entry (ref null). */
export interface HealthPlanExercise {
  id: string;
  ref?: { kind: 'exercise'; slug: string } | null;
  name: string;
  sets: number | null;
  reps: string | null;
  weight: string | null;
  rest_seconds: number | null;
  tempo: string | null;
  notes: string | null;
  /** What the library knew about this movement when it was added.
   *  `session_role` is the load-bearing field: it is what stops a
   *  progression adding a set to a warm-up. Without it that guard is
   *  decorative. Absent on rows added before capture existed. */
  meta?: PlanExerciseMeta | null;
}

/** A planned meal within a plan day. A catalogue recipe (ref set)
 *  derives its nutrition from the recipe × `servings`; a custom meal
 *  (ref null) carries hand-entered macros. */
export interface HealthPlanMeal {
  id: string;
  slot: 'breakfast' | 'lunch' | 'dinner' | 'snack';
  ref?: { kind: 'recipe'; slug: string } | null;
  name: string;
  servings: number | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  cook_time_minutes: number | null;  // recipe's real cook/prep time; shown so it visibly fits the slot's ceiling
  notes: string | null;
  /** What actually happened with this meal. Absent or null = UNRECORDED, which
   *  is not the same fact as 'skipped' — one is silence, the other is an
   *  answer, and every downstream reading depends on telling them apart.
   *  Mirrors core's MealLogged and the extension's field of the same name. */
  logged?: {
    state: 'ate' | 'skipped' | 'other';
    note: string | null;
    at: string;
  } | null;
  /** What the library knew about this dish when it was added — ingredients
   *  narrowed to the chosen level, times, keeping. Absent on meals added
   *  before capture existed. Absent is NOT empty: a plan with no meta cannot
   *  be shopped for, and the surface says so rather than producing a short
   *  list that looks complete. */
  meta?: PlanMealMeta | null;
}

export interface HealthPlanDay {
  day_index: number;
  kind: 'training' | 'rest' | 'active_recovery';
  title: string | null;
  training: HealthPlanExercise[];
  meals: HealthPlanMeal[];
  notes: string | null;
}

export interface HealthPlan {
  schema_version: 1;
  id: string;
  type: HealthPlanType;
  title: string;
  goal: string | null;
  source: HealthPlanSource;
  status: HealthPlanStatus;
  duration_days: number;
  start_date: string | null;
  profile_snapshot: HealthProfile | null;
  days: HealthPlanDay[];
  created_at: string;
  updated_at: string | null;
}

/** Lightweight summary for the Plans library grid. */
export interface HealthPlanSummary {
  id: string;
  type: HealthPlanType;
  title: string;
  status: HealthPlanStatus;
  duration_days: number;
  /** Plan start date (YYYY-MM-DD) so the Plans calendar can place it. */
  start_date: string | null;
  source: HealthPlanSource;
  updated_at: string | null;
  /** 1-based day indexes whose kind is 'rest'. Lets a calendar that only
   *  holds summaries mark rest days differently from training days —
   *  without it every day of a fitness plan wore the training dot. */
  rest_days?: number[];
  /** Days that actually have training / meals in them (13 Nov 2026). The
   *  sidebar calendar marks only these, so an empty plan shows nothing. */
  training_days?: number[];
  meal_days?: number[];
}

// ── Storage ───────────────────────────────────────────────────────────

function toSummary(p: HealthPlan): HealthPlanSummary {
  return {
    id: p.id, type: p.type, title: p.title, status: p.status,
    duration_days: p.duration_days, start_date: p.start_date, source: p.source, updated_at: p.updated_at,
    rest_days: p.days.filter((d) => d.kind === 'rest').map((d) => d.day_index),
    training_days: p.days.filter((d) => (d.training ?? []).length > 0).map((d) => d.day_index),
    meal_days: p.days.filter((d) => (d.meals ?? []).length > 0).map((d) => d.day_index),
  };
}

// Plan rows that still carry the LIBRARY's name show it in the app's
// language; rows the person named stay in their words (core
// health/catalogue-names, the same rule the extension uses). Names are
// fetched once per slug per language.
let catNames: { locale: string; names: CatalogueNames; asked: Set<string> } = { locale: '', names: emptyCatalogueNames(), asked: new Set() };

async function withNames(plan: HealthPlan): Promise<HealthPlan> {
  const locale = getLocale();
  if (catNames.locale !== locale) catNames = { locale, names: emptyCatalogueNames(), asked: new Set() };
  const cur = catNames;
  const miss = missingCatalogueSlugs([plan], cur.names);
  const slugs = {
    exercise: miss.exercise.filter((s) => !cur.asked.has(`e:${s}`)),
    recipe: miss.recipe.filter((s) => !cur.asked.has(`r:${s}`)),
  };
  const url = catalogueNamesUrl(locale, slugs);
  if (url) {
    slugs.exercise.forEach((s) => cur.asked.add(`e:${s}`));
    slugs.recipe.forEach((s) => cur.asked.add(`r:${s}`));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) cur.names = mergeCatalogueNames(cur.names, await res.json() as Partial<CatalogueNames>);
    } catch { /* offline: the saved names show, as before */ }
  }
  return applyCatalogueNames(plan, cur.names);
}

/** Read one plan by id, library-named rows in the app's language. Null when
 *  missing / malformed / unknown schema. */
export async function loadHealthPlan(id: string): Promise<HealthPlan | null> {
  const plan = await readHealthPlan(id);
  return plan ? withNames(plan) : null;
}

/** The plan exactly as stored (no name swap, no network). */
async function readHealthPlan(id: string): Promise<HealthPlan | null> {
  try {
    const raw = await readTextFile(await planFile(id), { baseDir: BaseDirectory.Home });
    const parsed = JSON.parse(raw) as HealthPlan;
    if (parsed && parsed.schema_version === 1) return parsed;
  } catch { /* missing / malformed — fall through */ }
  return null;
}

/** Lightweight summaries for the Plans library, most-recently-touched
 *  first. Derived live from the stored plan files. */
export async function loadHealthPlanIndex(): Promise<HealthPlanSummary[]> {
  let entries: Array<{ name: string }> = [];
  try {
    entries = await readDir(await plansDir(), { baseDir: BaseDirectory.Home });
  } catch {
    return [];
  }
  const out: HealthPlanSummary[] = [];
  for (const e of entries) {
    if (!e.name || !e.name.endsWith('.json')) continue;
    const p = await readHealthPlan(e.name.slice(0, -'.json'.length));
    if (p) out.push(toSummary(p));
  }
  return out.sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
}

/** Upsert a plan, stamping updated_at. Activating a plan archives any
 *  other active plan of the same type — one active plan per type feeds
 *  the daily dashboard. Returns the refreshed library index. */
export async function saveHealthPlan(plan: HealthPlan): Promise<HealthPlanSummary[]> {
  await mkdir(await plansDir(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  const now = new Date().toISOString();
  if (plan.status === 'active') {
    const index = await loadHealthPlanIndex();
    for (const other of index) {
      if (other.id === plan.id || other.type !== plan.type || other.status !== 'active') continue;
      const full = await readHealthPlan(other.id);
      if (full) {
        await writeTextFile(
          await planFile(other.id),
          JSON.stringify({ ...full, status: 'archived', updated_at: now }, null, 2),
          { baseDir: BaseDirectory.Home },
        );
      }
    }
  }
  const next: HealthPlan = { ...plan, schema_version: 1, updated_at: now };
  await writeTextFile(await planFile(next.id), JSON.stringify(next, null, 2), { baseDir: BaseDirectory.Home });
  return loadHealthPlanIndex();
}

/** Delete a plan. Returns the refreshed library index. */
export async function deleteHealthPlan(id: string): Promise<HealthPlanSummary[]> {
  try {
    await remove(await planFile(id), { baseDir: BaseDirectory.Home });
  } catch { /* already gone */ }
  return loadHealthPlanIndex();
}
