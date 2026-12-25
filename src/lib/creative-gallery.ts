/**
 * Creative Studio gallery — local-first persistence for every medium.
 *
 * Account-scoped + local only: binaries are written to
 * ~/.ava/users/<id>/creative/<kind>/ and metadata.json is the source of truth.
 * No cloud — everything Creative Studio makes stays on the machine and travels
 * with the local data export. (The extension uses the exact same folder, so
 * creative made on either surface shows on both.)
 *
 * Per-medium gallery state is exposed via a React hook; the surrounding
 * Creative Studio page calls saveGenerated()/deleteItem() and consumes the
 * items array. The OutputCard component renders each entry.
 */

import { writeFile, readFile, readTextFile, mkdir, stat, BaseDirectory, remove } from '@tauri-apps/plugin-fs';
import { homeDir, join } from '@tauri-apps/api/path';
import { convertFileSrc } from '@tauri-apps/api/core';
import { makerOfModel } from '@ava/core/creative';
import { dataRoot } from './data-root';
import { runOneshot } from './oneshot';
import { getSidecar, type SidecarEvent } from './sidecar';
import { useEffect, useState, useCallback } from 'react';

// ── Types ─────────────────────────────────────────────────────────────────

export type MediumKind = 'image' | 'music' | 'voice' | 'sfx' | 'video';

/** Single gallery entry. `url` is the Tauri asset-protocol URL the OutputCard
 *  plays / displays; `localPath` is the on-disk file (used for Delete). */
export interface GalleryItem {
  id: string;
  kind: MediumKind;
  url: string;
  prompt: string;
  title: string;
  createdAt: string;
  localPath?: string;
  /** Override the on-disk file extension. Defaults to TYPE_TO_EXT[kind]. Design
   *  Studio icons set 'png' so their transparent bytes keep a correct extension
   *  (the kind default for images is the lossy 'jpg', which has no alpha). */
  ext?: string;
  /** Which Creative Studio lane made this (icon / logo / image / …). Routes the
   *  file into its own on-disk folder and lets the Library sort it into the
   *  matching section. Absent = fall back to the medium's default folder. Logo
   *  variants also share a `logo_<ts>_<variant>` id so the Library groups them
   *  as one card. */
  designType?: string;
  /** Extension-schema fields. The creative folder is SHARED with the VS Code
   *  extension, whose creative-store writes `path` (relative) + `absolutePath`
   *  (+ `bytes`) instead of `localPath`. We persist these too so items made on
   *  either surface are readable on both — the Library reads absolutePath to
   *  show a preview off disk. */
  path?: string;
  absolutePath?: string;
  bytes?: number;
  /** How it was made, for the making record — the same fields the extension
   *  writes. 'generated' = an AI model made it (aiModel names which);
   *  'composed' = built by code from shapes and fonts, like a logo. Absent on
   *  anything saved before 9 Nov 2026: unknown, never guessed. */
  origin?: 'generated' | 'composed';
  aiModel?: string;
  aiProvider?: string;
}

const TYPE_TO_DIR: Record<MediumKind, string> = {
  image: 'images',
  music: 'audio',
  voice: 'voice',
  sfx: 'sfx',
  video: 'video',
};

/** Design-type overrides for the on-disk folder — each lane gets its own folder
 *  (mirrors the extension's per-type creative store) instead of everything
 *  piling into images/. Absent design types fall back to TYPE_TO_DIR[kind]. */
const DESIGN_TYPE_TO_DIR: Record<string, string> = {
  icon: 'icons',
  logo: 'logos',
};

const TYPE_TO_EXT: Record<MediumKind, string> = {
  image: 'jpg',
  music: 'mp3',
  voice: 'mp3',
  sfx: 'mp3',
  video: 'mp4',
};

// ── Local persistence ──────────────────────────────────────

/** The creative dir relative to the home dir: ~/.ava/users/<id>/creative when
 *  signed in (shared with the extension), ~/.ava/creative for BYOK/no-account. */
const creativeDir = async (): Promise<string> => `${await dataRoot()}/creative`;
const metadataRel = async (): Promise<string> => `${await creativeDir()}/metadata.json`;

/** metadata.json is the local gallery's source of truth. Each entry carries
 *  enough info to re-render without a re-fetch. */
async function readLocalMetadata(): Promise<GalleryItem[]> {
  try {
    const raw = await readTextFile(await metadataRel(), { baseDir: BaseDirectory.Home }).catch(() => '[]');
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let nextRequest = 0;

/** Change the list through core's one safe writer (locked, swapped in whole,
 *  never over a list that couldn't be read). Without a chat sidecar (no key
 *  yet) a one-off job does it, so the Library never needs a key. */
async function changeLocalMetadata(op: 'put' | 'remove' | 'rename', args: Record<string, unknown>): Promise<{ changed: boolean }> {
  await dataRoot(); // the account-era merge finishes before anything is written
  const sc = getSidecar();
  let result: { changed: boolean };
  if (!sc.isReady) {
    result = (await runOneshot<{ result: { changed: boolean } }>({ cmd: 'library_index', op, args }, 30_000)).result;
  } else {
    const requestId = `library-${Date.now()}-${nextRequest++}`;
    result = await new Promise((resolve, reject) => {
      const handler = (e: SidecarEvent) => {
        const m = e as unknown as { event: string; requestId?: string; ok?: boolean; result?: { changed: boolean }; error?: string };
        if (m.event !== 'library_index_result' || m.requestId !== requestId) return;
        sc.offAny(handler);
        clearTimeout(timer);
        if (m.ok && m.result) resolve(m.result);
        else reject(new Error(m.error || 'The Library could not be saved.'));
      };
      const timer = setTimeout(() => { sc.offAny(handler); reject(new Error('The Library did not answer.')); }, 20_000);
      sc.onAny(handler);
      void sc.libraryIndex(requestId, op, args).catch((err: unknown) => { sc.offAny(handler); clearTimeout(timer); reject(err); });
    });
  }
  // Every save AND delete funnels through here, so it's the one place that has
  // to tell the storage bars (Command Centre + Library) the footprint moved.
  try { window.dispatchEvent(new CustomEvent('ava-storage-changed')); } catch { /* non-DOM caller */ }
  return result;
}

/** Write the binary bytes of a generation to disk and return the Tauri
 *  asset-protocol URL the WebView can load. Accepts a data URI (decode base64)
 *  or a remote https URL (download then save). Returns null on failure. */
async function saveBinaryToDisk(item: GalleryItem): Promise<{ assetUrl: string; localPath: string; absolutePath: string; path: string; bytes: number } | null> {
  try {
    const home = await homeDir();
    const folder = (item.designType && DESIGN_TYPE_TO_DIR[item.designType]) ?? TYPE_TO_DIR[item.kind];
    const dir = `${await creativeDir()}/${folder}`;
    await mkdir(dir, { baseDir: BaseDirectory.Home, recursive: true }).catch(() => {});
    const filePath = `${dir}/${item.id}.${item.ext ?? TYPE_TO_EXT[item.kind]}`;

    let bytes: Uint8Array | null = null;
    if (item.url.startsWith('data:')) {
      const comma = item.url.indexOf(',');
      const header = item.url.slice(0, comma);
      const payload = item.url.slice(comma + 1);
      if (/;base64/i.test(header)) {
        bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      } else {
        // URL-encoded data URL (e.g. `data:image/svg+xml,<svg…>`) — NOT base64.
        // Decoding it with atob would corrupt the file; decode as text instead.
        bytes = new TextEncoder().encode(decodeURIComponent(payload));
      }
    } else {
      const res = await fetch(item.url);
      if (!res.ok) return null;
      bytes = new Uint8Array(await res.arrayBuffer());
    }

    await writeFile(filePath, bytes, { baseDir: BaseDirectory.Home });
    const absPath = await join(home, filePath);
    const relToCreative = `${folder}/${item.id}.${item.ext ?? TYPE_TO_EXT[item.kind]}`;
    return { assetUrl: convertFileSrc(absPath), localPath: filePath, absolutePath: absPath, path: relToCreative, bytes: bytes.length };
  } catch (err) {
    console.warn('[creative-gallery] saveBinaryToDisk failed:', err);
    return null;
  }
}

async function deleteFromDisk(localPath: string): Promise<void> {
  try {
    await remove(localPath, { baseDir: BaseDirectory.Home });
  } catch {
    /* file might already be gone */
  }
}

/** Remove a local creative asset's metadata entry so it doesn't reappear after
 *  the Library deletes its file. Shared metadata.json is the source of truth. */
export async function removeLocalCreative(id: string): Promise<void> {
  await changeLocalMetadata('remove', { ids: [id] })
    .catch((err) => console.warn('[creative-gallery] remove failed:', err));
}

/** Rename a stored asset. Only the metadata `title` changes — the file on disk
 *  keeps its id-based name, so every path already handed out (to the Library,
 *  to Ava via browse_library, or copied into a project) stays valid. Renaming
 *  the file would silently break those. Returns the new title, or null if the
 *  id is unknown / the title is empty. */
export async function renameLocalCreative(id: string, title: string): Promise<string | null> {
  const next = title.trim();
  if (!next) return null;
  const done = await changeLocalMetadata('rename', { id, title: next }).catch(() => ({ changed: false }));
  return done.changed ? next : null;
}

/** Where the user's project is, as the app records it. App.tsx keeps this key
 *  deliberately in sync with its own state so the sidecar and other components
 *  agree; reading it here avoids threading the folder through every caller. */
function currentProjectFolder(): string | null {
  try { return localStorage.getItem('ava-ide-project-folder') || null; } catch { return null; }
}

/**
 * Copy a Studio asset into the user's project so it can actually be used in
 * code — the library lives outside any project, so a reference
 * to it would only ever work on this machine.
 *
 * Destination follows the project's OWN convention: the first of public/,
 * src/assets/, assets/, static/, images/ that already exists, falling back to
 * creating images/. Deliberately NOT <project>/.ava/creative — that's
 * gitignored, so the asset would work locally and vanish for everyone else.
 *
 * Returns the project-relative path, ready to paste into code, plus the
 * absolute one for revealing. Null if there's no project open or no such asset.
 */
export async function copyCreativeToProject(
  id: string,
): Promise<{ relPath: string; absPath: string } | null> {
  const projectRoot = currentProjectFolder();
  if (!projectRoot) return null;

  const meta = await readLocalMetadata();
  const item = meta.find((m) => m.id === id);
  if (!item) return null;

  // An animation's card: its engine file, under the name Unreal knows it by
  // (A_<Model>_<Clip>.fbx), never the moving picture the card shows. `fbx` is
  // relative to the creative folder (core's syncAnimationCards).
  const raw = item as unknown as { kind: string; fbx?: string };
  const isAnim = raw.kind === 'animation';
  if (isAnim && (!raw.fbx || raw.fbx.split('/').includes('..'))) throw new Error('This animation has no engine file yet.');
  // localPath is the absolute on-disk path stamped at save time.
  const source = isAnim ? await join(await homeDir(), await creativeDir(), raw.fbx!) : item.localPath;
  if (!source) return null;

  // stat(), not exists(): fs:allow-stat is in the capability scope but
  // fs:allow-exists is NOT, so exists() would be denied at runtime.
  const isDir = async (p: string): Promise<boolean> => {
    try { return (await stat(p)).isDirectory; } catch { return false; }
  };
  const isTaken = async (p: string): Promise<boolean> => {
    try { await stat(p); return true; } catch { return false; }
  };

  // A game engine's own folder first (the same rules as core's
  // projectAssetDir, which models and GIMP work use): Unity Assets/, Unreal
  // Content/ (every Unreal project has Config/DefaultEngine.ini), Godot assets/.
  let destDir: string | null = null;
  if (await isTaken(`${projectRoot}/ProjectSettings/ProjectVersion.txt`) && await isDir(`${projectRoot}/Assets`)) destDir = `${projectRoot}/Assets`;
  else if (await isTaken(`${projectRoot}/Config/DefaultEngine.ini`)) destDir = `${projectRoot}/Content`;
  else if (await isTaken(`${projectRoot}/project.godot`)) destDir = `${projectRoot}/assets`;
  if (destDir) await mkdir(destDir, { recursive: true }).catch(() => {});

  const PREFERRED = ['public', 'src/assets', 'assets', 'static', 'images'];
  for (const candidate of destDir ? [] : PREFERRED) {
    const abs = `${projectRoot}/${candidate}`;
    if (await isDir(abs)) { destDir = abs; break; }
  }
  if (!destDir) {
    destDir = `${projectRoot}/images`;
    await mkdir(destDir, { recursive: true }).catch(() => {});
  }

  // Name it after the user's title where we can — that's the name they gave it
  // — keeping the original extension, and never clobbering an existing file.
  // An animation keeps its file's own name.
  const fbxName = isAnim ? raw.fbx!.split('/').pop()! : '';
  const ext = isAnim ? 'fbx' : item.ext ?? TYPE_TO_EXT[item.kind];
  const base = isAnim ? fbxName.replace(/\.fbx$/i, '') : (item.title || 'asset')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'asset';

  let filename = `${base}.${ext}`;
  let n = 2;
  while (await isTaken(`${destDir}/${filename}`)) {
    filename = `${base}-${n++}.${ext}`;
  }

  const absPath = `${destDir}/${filename}`;
  const bytes = await readFile(source);
  await writeFile(absPath, bytes);

  const relPath = absPath.slice(projectRoot.length + 1);
  return { relPath, absPath };
}

/** Every local creative item across all media, newest-first — for the Library
 *  Assets grid (which shows all kinds together, not one medium). */
export async function readAllLocalCreative(): Promise<GalleryItem[]> {
  const items = await readLocalMetadata();
  return items.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

// ── Hook ──────────────────────────────────────────────────────────────────

/** Per-medium gallery hook. Loads on mount, exposes save/delete. Items are
 *  sorted newest-first. Local only — no cloud. */
export function useCreativeGallery(kind: MediumKind) {
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const local = await readLocalMetadata();
      const merged = local
        .filter((item) => item.kind === kind)
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
      setItems(merged);
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    reload();
  }, [reload]);

  /** Persist a freshly-generated item to disk + metadata. Always inserts into
   *  the in-memory gallery so the user sees it immediately. */
  const saveGenerated = useCallback(async (
    args: { id?: string; prompt: string; title: string; url: string; ext?: string; designType?: string; made?: { origin: 'generated' | 'composed'; aiModel?: string } },
  ): Promise<GalleryItem> => {
    const id = args.id ?? `${kind}_${Date.now()}`;
    let item: GalleryItem = {
      id,
      kind,
      url: args.url,
      prompt: args.prompt,
      title: args.title,
      createdAt: new Date().toISOString(),
      ext: args.ext,
      designType: args.designType,
      ...(args.made ? { origin: args.made.origin, ...(args.made.aiModel ? { aiModel: args.made.aiModel, aiProvider: makerOfModel(args.made.aiModel) } : {}) } : {}),
    };

    const saved = await saveBinaryToDisk(item);
    if (saved) {
      // Record BOTH our fields and the extension's (absolutePath/path/bytes) so
      // an item saved in the IDE is readable in the extension's Library too.
      item = { ...item, url: saved.assetUrl, localPath: saved.localPath, absolutePath: saved.absolutePath, path: saved.path, bytes: saved.bytes };
    }
    await changeLocalMetadata('put', { item: item as unknown as Record<string, unknown> })
      .catch((err) => console.warn('[creative-gallery] save failed:', err));

    setItems((prev) => [item, ...prev.filter((p) => p.id !== item.id)]);
    return item;
  }, [kind]);

  /** Remove an item from disk + metadata + the in-memory list. */
  const deleteItem = useCallback(async (item: GalleryItem) => {
    setItems((prev) => prev.filter((p) => p.id !== item.id));
    if (item.localPath) {
      await deleteFromDisk(item.localPath);
    }
    await changeLocalMetadata('remove', { ids: [item.id] })
      .catch((err) => console.warn('[creative-gallery] remove failed:', err));
  }, []);

  return { items, loading, reload, saveGenerated, deleteItem };
}

/** Trigger a download of any URL — works for Tauri asset-protocol URLs and
 *  https / data: equivalently. Used by the OutputCard's Download pill. */
export async function downloadGalleryItem(item: GalleryItem): Promise<void> {
  const a = document.createElement('a');
  a.href = item.url;
  a.download = `${item.kind}_${item.id}.${item.ext ?? TYPE_TO_EXT[item.kind]}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/** Copy the prompt to the clipboard — used by the OutputCard's Copy pill.
 *  Returns true on success so the UI can show a "copied" flash. */
export async function copyGalleryPrompt(item: GalleryItem): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(item.prompt);
    return true;
  } catch {
    return false;
  }
}
