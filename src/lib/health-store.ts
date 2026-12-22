// Local-first storage for the IDE's health surface — the operator's
// HealthProfile and the per-date HealthDailyPlan.
//
// The extension keeps these in VS Code globalState; the IDE has no
// such store, so they live on disk under ~/.ava/health/ via Tauri fs
// — the same pattern the creative gallery uses for its local metadata.
//
// Local-first by design: works fully with no account. Cloud backup is
// the separate, opt-in `health_profile` sync category.

import type { HealthGoal } from '@ava/core/health/goals';
import type { FoodAdventure } from '@ava/core/health/cuisines';
import { readTextFile, writeTextFile, mkdir, BaseDirectory } from '@tauri-apps/plugin-fs';
import { dataRoot } from './data-root';

// Account-scoped paths — ~/.ava/users/<id>/... when signed in (the same files
// the extension reads/writes), ~/.ava/... for BYOK / no-account.
const healthDir = async (): Promise<string> => `${await dataRoot()}/health`;
const profilePath = async (): Promise<string> => `${await healthDir()}/profile.json`;
const generalProfilePath = async (): Promise<string> => `${await dataRoot()}/general.json`;
const planPath = async (date: string): Promise<string> => `${await healthDir()}/plan-${date}.json`;

// ── Types — mirror of the extension's health profile / plan shapes ────────

export interface HealthProfile {
  schema_version: 1;
  updated_at: string | null;
  /** @deprecated Body basics moved to GeneralProfile (general.json). Kept
   *  optional so legacy profile.json still parses + migration can seed General
   *  from it. New writes omit it; reads of body fields go through General. */
  body?: {
    sex: 'female' | 'male' | 'other' | null;
    date_of_birth: string | null;
    height_cm: number | null;
    weight_kg: number | null;
    body_fat_pct: number | null;
  };
  goals: {
    primary: HealthGoal | null;
    /** A second goal, if they have one (22 Dec 2026). */
    secondary?: HealthGoal | null;
    weekly_focus: string | null;
  };
  constraints: {
    allergens: string[];
    dietary: string[];
    injuries: string[];
    equipment_available: string[];
    minutes_per_day_target: number | null;
  };
  /** Food taste — soft steering for meal plans (likes/dislikes) + favourite
   *  cuisines that focus the global catalogue. Optional for legacy profiles.
   *  Mirrors the extension's HealthProfile.food. */
  food?: {
    likes: string[];
    dislikes: string[];
    cuisines: string[];
    /** Their everyday food. Asked, never guessed (22 Dec 2026). */
    home_cuisines?: string[];
    /** How far from home cooking they want to go; absent = not said. */
    adventure?: FoodAdventure | null;
  };
  schedule: {
    training_window: { start: string | null; end: string | null };
    meal_times: { breakfast: string | null; lunch: string | null; dinner: string | null };
    sleep_target: { bedtime: string | null; wake: string | null };
    /** How long the user has to cook, set per day AND per meal — the data Ava
     *  needs to slot the right recipe into each real slot (a quick weekday
     *  breakfast, a longer weekend dinner). `by_day` keyed '0'–'6' (Sun–Sat);
     *  each day carries a tier per meal ('15'|'30'|'60'|'60+', null = Any).
     *  Optional so existing profiles stay valid; absent = no constraint. */
    cooking_time?: { by_day: Record<string, { breakfast: string | null; lunch: string | null; dinner: string | null }> };
  };
  /** Training — how often, and WHICH days. Both fields already reached the
   *  generate routes long before either surface could edit them, so a gap here
   *  was silently planned around instead of asked about. Mirrors the
   *  extension's HealthProfile.training exactly; the shapes must not drift or
   *  a profile written on one surface loses fields on the other. */
  training?: {
    experience: 'beginner' | 'intermediate' | 'advanced' | null;
    days_per_week: number | null;
    /** WHICH days, not just how many. `schedule.training_window` gives the time
     *  of day but nothing said "Mon/Wed/Fri", and you cannot shape a week
     *  without knowing that. */
    training_days: ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[];
    /** A lift they can already do, so weight prescription has somewhere to
     *  start. No editor yet on either surface — a repeating sub-form, not a
     *  field — but the shape round-trips so nothing is lost in sync. */
    baseline_lifts: { ref?: { kind: 'exercise'; slug: string } | null; name: string; weight_kg: number | null; reps: number | null }[];
    /** Body parts they want to work on: the Exercises tab's cards. */
    focus_areas?: string[];
    exercises_liked?: string[];
    /** Left out of what Ava plans; never hidden in the library. */
    exercises_disliked?: string[];
  } | null;
  kitchen?: {
    /** Deliberately the same values as `recipe_versions.level`, so a profile
     *  picks the right VERSION of a recipe, not just the right recipe. */
    level: 'beginner' | 'intermediate' | 'expert' | null;
    /** Coarse writers into `schedule.cooking_time`, which is canonical
     *  (decision 25, 28 Jul). Weekday fills Mon–Fri, weekend fills Sat–Sun,
     *  all three meals. They are NOT a second source of truth. */
    minutes_weekday: number | null;
    minutes_weekend: number | null;
    /** Drives servings, leftovers and the shopping list — all wrong without it. */
    household_size: number | null;
    /** Food budget: a ceiling on `recipes.cost_tier` (core health/cost.ts).
     *  Edited in Health → About you → Kitchen on both surfaces (6 Dec 2026). */
    cost_tier: string | null;
    /** 'cook_fresh' | 'eat_twice' | 'freeze_extra'; absent = not said. */
    batch_cooking?: string | null;
  } | null;
}

/** General profile — identity + body basics, stored at account level
 *  (~/.ava/general.json), separate from health so it's reusable beyond the
 *  health surface. Split out of HealthProfile.body on 2026-06-21; the health
 *  room + plans read across both. Mirrors the extension's GeneralProfile. */
export interface GeneralProfile {
  schema_version: 1;
  updated_at: string | null;
  display_name: string | null;
  sex: 'female' | 'male' | 'other' | null;
  date_of_birth: string | null;
  height_cm: number | null;
  weight_kg: number | null;
  body_fat_pct: number | null;
  units: 'metric' | 'imperial' | null;
}

export interface HealthDailyPlanItem {
  id: string;
  time: string;
  kind: 'mobility' | 'meal' | 'workout' | 'rest' | 'sleep' | 'note';
  title: string;
  detail?: string | null;
  ref?: { kind: 'exercise' | 'recipe' | 'workout'; slug: string } | null;
  duration_minutes?: number | null;
  status: 'pending' | 'done' | 'skipped';
}

export interface HealthDailyLog {
  meals: Array<{ id: string; time: string; description: string | null; calories: number | null; protein_g: number | null }>;
  water_ml: number;
  sleep_hours: number | null;
  /** 1 = drained, 5 = thriving. */
  mood: 1 | 2 | 3 | 4 | 5 | null;
}

export interface HealthDailyPlan {
  schema_version: 1;
  date: string;
  morning_brief: string | null;
  brief_reasoning: string | null;
  items: HealthDailyPlanItem[];
  log: HealthDailyLog;
  updated_at: string | null;
}

// ── Empty scaffolds — returned when nothing has been saved yet ────────────

/** A blank profile — all fields null / arrays empty. Mirrors the
 *  extension host's getHealthProfile() scaffold. */
export function emptyHealthProfile(): HealthProfile {
  return {
    schema_version: 1,
    updated_at: null,
    goals: { primary: null, weekly_focus: null },
    constraints: { allergens: [], dietary: [], injuries: [], equipment_available: [], minutes_per_day_target: null },
    food: { likes: [], dislikes: [], cuisines: [] },
    schedule: {
      training_window: { start: null, end: null },
      meal_times: { breakfast: null, lunch: null, dinner: null },
      sleep_target: { bedtime: null, wake: null },
    },
  };
}

/** A blank plan for a date — minted when the operator opens / logs
 *  against a day with no plan yet. */
export function emptyHealthDailyPlan(date: string): HealthDailyPlan {
  return {
    schema_version: 1,
    date,
    morning_brief: null,
    brief_reasoning: null,
    items: [],
    log: { meals: [], water_ml: 0, sleep_hours: null, mood: null },
    updated_at: null,
  };
}

// ── Shopping (13 Nov 2026) ── ticks and "already in the cupboard" staples in
// shopping.json beside profile.json, the same file the extension reads, so
// they follow you between the two.

export interface ShoppingState {
  schema_version: 1;
  staples: string[];
  ticks: Record<string, string[]>;
  updated_at: string | null;
}
const shoppingPath = async (): Promise<string> => `${await healthDir()}/shopping.json`;

export async function loadShoppingState(): Promise<ShoppingState> {
  try {
    const s = JSON.parse(await readTextFile(await shoppingPath(), { baseDir: BaseDirectory.Home })) as ShoppingState;
    if (s && s.schema_version === 1) return { schema_version: 1, staples: Array.isArray(s.staples) ? s.staples : [], ticks: s.ticks && typeof s.ticks === 'object' ? s.ticks : {}, updated_at: s.updated_at ?? null };
  } catch { /* none yet */ }
  return { schema_version: 1, staples: [], ticks: {}, updated_at: null };
}

export async function saveShoppingState(state: ShoppingState): Promise<void> {
  // A trip's ticks matter for weeks, not forever: keep the 26 most recent.
  const ticks = Object.fromEntries(Object.entries(state.ticks ?? {}).slice(-26));
  await mkdir(await healthDir(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  await writeTextFile(await shoppingPath(), JSON.stringify({ ...state, schema_version: 1, ticks, updated_at: new Date().toISOString() }, null, 2), { baseDir: BaseDirectory.Home });
}

// ── Storage ───────────────────────────────────────────────────────────────

/** Read the operator's HealthProfile from disk. Returns the empty
 *  scaffold when no profile has been saved yet, or the file is
 *  missing / malformed / from an unknown schema version. */
export async function loadHealthProfile(): Promise<HealthProfile> {
  try {
    const raw = await readTextFile(await profilePath(), { baseDir: BaseDirectory.Home });
    const parsed = JSON.parse(raw) as HealthProfile;
    if (parsed && parsed.schema_version === 1) return parsed;
  } catch { /* missing / malformed — fall through to scaffold */ }
  return emptyHealthProfile();
}

/** Persist the HealthProfile to disk, stamping updated_at. */
export async function saveHealthProfile(profile: HealthProfile): Promise<void> {
  const next: HealthProfile = { ...profile, schema_version: 1, updated_at: new Date().toISOString() };
  await mkdir(await healthDir(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  await writeTextFile(await profilePath(), JSON.stringify(next, null, 2), { baseDir: BaseDirectory.Home });
  // Lists showing "what fits you" re-check against the new rules (Health Part 3).
  try { window.dispatchEvent(new Event('ava-health-profile-saved')); } catch { /* no window in tests */ }
}

// ── General profile (identity + body basics) ──────────────────────────────

export function emptyGeneralProfile(): GeneralProfile {
  return {
    schema_version: 1,
    updated_at: null,
    display_name: null,
    sex: null,
    date_of_birth: null,
    height_cm: null,
    weight_kg: null,
    body_fat_pct: null,
    units: 'metric',
  };
}

/** Read the GeneralProfile from ~/.ava/general.json. On first read, if no
 *  general profile exists but a legacy HealthProfile carries body basics, seed
 *  it (non-destructively — health.json is left untouched) and persist. */
export async function loadGeneralProfile(): Promise<GeneralProfile> {
  try {
    const raw = await readTextFile(await generalProfilePath(), { baseDir: BaseDirectory.Home });
    const parsed = JSON.parse(raw) as GeneralProfile;
    if (parsed && parsed.schema_version === 1) return parsed;
  } catch { /* missing / malformed — fall through to migrate/scaffold */ }
  // Migrate from a legacy health profile's body block, once.
  const seeded = emptyGeneralProfile();
  try {
    const rawHealth = await readTextFile(await profilePath(), { baseDir: BaseDirectory.Home });
    const health = JSON.parse(rawHealth) as HealthProfile;
    if (health?.body) {
      seeded.sex = health.body.sex;
      seeded.date_of_birth = health.body.date_of_birth;
      seeded.height_cm = health.body.height_cm;
      seeded.weight_kg = health.body.weight_kg;
      seeded.body_fat_pct = health.body.body_fat_pct;
      seeded.updated_at = health.updated_at ?? null;
      await saveGeneralProfile(seeded);
    }
  } catch { /* no legacy body — return blank scaffold */ }
  return seeded;
}

/** Persist the GeneralProfile to ~/.ava/general.json, stamping updated_at. */
export async function saveGeneralProfile(profile: GeneralProfile): Promise<void> {
  const next: GeneralProfile = { ...profile, schema_version: 1, updated_at: new Date().toISOString() };
  await mkdir(await dataRoot(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  await writeTextFile(await generalProfilePath(), JSON.stringify(next, null, 2), { baseDir: BaseDirectory.Home });
  // The Profile page re-reads what Ava sees after every save.
  try { window.dispatchEvent(new Event('ava-general-profile-saved')); } catch { /* no window in tests */ }
}

/** Read the daily plan for an ISO date (YYYY-MM-DD). Returns the empty
 *  scaffold when no plan has been saved for that day. */
export async function loadHealthDailyPlan(date: string): Promise<HealthDailyPlan> {
  try {
    const raw = await readTextFile(await planPath(date), { baseDir: BaseDirectory.Home });
    const parsed = JSON.parse(raw) as HealthDailyPlan;
    if (parsed && parsed.schema_version === 1 && parsed.date === date) return parsed;
  } catch { /* missing / malformed — fall through to scaffold */ }
  return emptyHealthDailyPlan(date);
}

/** Persist a daily plan to disk, stamping updated_at. */
export async function saveHealthDailyPlan(plan: HealthDailyPlan): Promise<void> {
  const next: HealthDailyPlan = { ...plan, schema_version: 1, updated_at: new Date().toISOString() };
  await mkdir(await healthDir(), { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
  await writeTextFile(await planPath(plan.date), JSON.stringify(next, null, 2), { baseDir: BaseDirectory.Home });
}
