// What Ava asks about: the mode and each category the person set, in the
// 'ava-ide-settings' blob, matched with the extension by shared-settings.ts.
// Every change here also reaches the running sidecar. Until 20 Dec 2026 a mode
// waited for a restart, and the categories were forgotten at one.
import { withCategoryPermission, type PresetMode, type SavedCategoryPermissions } from '@ava/core/permission-categories';
import { getSidecar } from './sidecar';

const KEY = 'ava-ide-settings';
/** The Settings page re-reads the blob on this. */
export const PERMISSIONS_CHANGED = 'ava-permissions-changed';

function readBlob(): Record<string, unknown> {
  try {
    const b = JSON.parse(localStorage.getItem(KEY) || '{}');
    return b && typeof b === 'object' ? b : {};
  } catch { return {}; }
}

export function readPermissions(): { mode: PresetMode; categories: SavedCategoryPermissions } {
  const b = readBlob();
  const mode = b.permissionMode === 'strict' || b.permissionMode === 'autonomous' ? b.permissionMode : 'balanced';
  return { mode, categories: (b.categoryPermissions as SavedCategoryPermissions) ?? {} };
}

/** Make the running sidecar follow what is saved. At start it gets the same from its config. */
export function applyPermissions(): void {
  const { mode, categories } = readPermissions();
  const sc = getSidecar();
  if (sc.isReady) sc.setPermission(mode, categories).catch(() => { /* its next start reads them */ });
  window.dispatchEvent(new CustomEvent(PERMISSIONS_CHANGED));
}

function write(fields: Record<string, unknown>): void {
  try { localStorage.setItem(KEY, JSON.stringify({ ...readBlob(), ...fields })); } catch { /* storage off */ }
  applyPermissions();
}

/** A mode sets every category to it, so earlier choices are dropped. */
export function choosePreset(mode: PresetMode): void {
  write({ permissionMode: mode, categoryPermissions: {} });
}

export function saveCategoryPermission(category: string, permission: string): void {
  const { mode, categories } = readPermissions();
  write({ categoryPermissions: withCategoryPermission(mode, categories, category, permission) });
}

/** The categories as they came from the extension, or null for none. */
export function takeCategoryPermissions(v: unknown): void {
  write({ categoryPermissions: v && typeof v === 'object' ? v : {} });
}
