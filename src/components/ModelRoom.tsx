import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { BRIEF_FIRST, groupFinals } from '@ava/core/creative';
import { convertFileSrc } from '@tauri-apps/api/core';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { getSidecar, type SidecarEvent } from '../lib/sidecar';
import { studioTalkOn } from '../lib/studio-talk';
import { tt } from '../lib/i18n';
import { useBlenderLive, setBlenderLive, blenderRoomName, blenderLiveLine } from '../lib/blender-live';
import { LazyModelViewer } from './LazyModelViewer';
import { Select } from './Select';
import { MissingApp } from './MissingApp';
import { FolderPicker, PlanChip, useLibraryFolders } from './LibraryFolders';

// ─── The Blender (Headless) room — the IDE's mirror of the extension's ──────
//
// The brief card beside the model. Ava researches and proposes the brief
// (design_propose_model_brief, in core); it lands here; he questions it with
// her in the dock, edits it on the card if he wants, and AGREES it here — the
// only way a brief becomes agreed, and design_build_model refuses until then.
// Agreeing says so in the chat, as him, so she carries on.
//
// Models come from the sidecar (list_models → models_list), which watches
// every model's brief.json and the creative index, so the card and the viewer
// update on their own while Ava works.

export interface IdeModel {
  slug: string;
  name: string;
  built: boolean;
  updatedAt: string;
  creativeId?: string;
  previewPath?: string;
  glbPath?: string;
  folder: string;
  files?: string[];
  triangles?: number;
  sizeM?: number[];
  blenderVersion?: string;
  /** GIMP work: how many images are in it. */
  imageCount?: number;
  /** Versions on the stage for them to choose between. A 3D model's can be
   *  turned (glbPath), and stay to look at once one is chosen (picked). */
  options?: null | { set?: string; question: string; picked?: number; items: Array<{ label: string; note?: string; path: string; glbPath?: string; triangles?: number }> };
  /** Their own art, for Ava to use or test against. */
  references?: string[];
  /** A character's animations, each with its own brief. */
  clips?: Array<{ clip: string; status: 'proposed' | 'agreed'; editedByPerson: boolean; pictureFrom: 'chat' | 'card'; made: boolean; madeOn?: string; reasoning: string; fields: Array<{ key: string; label: string; value: string }> }>;
  /** Pictures Ava found, with their credits. For looking, never in the model. */
  found?: Array<{ file: string; title: string; source: string; page: string; author: string; licence: string; at: string; path: string }>;
  /** GIMP work: the finished files. */
  finals?: Array<{ file: string; path: string }>;
  history?: Array<{ number: number; label: string; at: string; path?: string }>;
  versions?: string[];
  main?: string | null;
  brief: null | {
    status: 'proposed' | 'agreed';
    editedByPerson: boolean;
    reasoning: string;
    /** Blender briefs: what is being made. Older briefs have none. */
    kind?: 'prop' | 'character';
    /** Where his picture came from: his own words in chat, or typed on the card. */
    pictureFrom?: 'chat' | 'card';
    /** A stand-in: the character (slug) Unreal's mannequin is standing in for. */
    standInFor?: string;
    mannequin?: 'quinn' | 'manny';
    fields: Array<{ key: string; label: string; value: string }>;
  };
}

/** A local file as a URL the WebView can load. The version stamp makes each
 *  rebuild a new URL — the preview and .glb are rewritten at the same path. */
export const fileUrl = (p: string | undefined, v: string) => (p ? `${convertFileSrc(p)}?v=${encodeURIComponent(v)}` : undefined);

/** Say it to Ava in the design chat, as him (the dock listens for this). */
function sayToAva(text: string) {
  window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text } }));
}

/** What really exists in the room, checked this moment: the one thing a memory
 *  cannot tell her. Her notes outlive the work, so without this she describes
 *  deleted pieces as still on disk (4 Nov 2026). */
export function roomRoster(names: string[]): string {
  return names.length
    ? `Everything that exists in this room right now: ${names.map((n) => `"${n}"`).join(', ')}.`
    : 'This room is EMPTY right now: no briefs, no files, nothing on disk.';
}

/** The card as it stands, for Ava's context every turn — including his edits. */
export function modelPanelSummary(m: IdeModel | null, gimp = false, work: string[] = []): string {
  const roster = roomRoster(work);
  if (!m) return `${roster} Nothing is on the stage: they are starting something new here. Ask what they want to make; a new piece needs a NEW name, because the same name continues the old work. ${BRIEF_FIRST}`;
  const head = `${gimp ? 'Work' : 'Model'} on the stage: "${m.name}"${m.brief?.standInFor ? ` (a STAND-IN: Unreal's ${m.brief.mannequin === 'manny' ? 'Manny' : 'Quinn'} for the character "${m.brief.standInFor}"; its clips are that character's)` : m.brief?.kind ? ` (a ${m.brief.kind})` : ''} (${m.built ? 'made' : 'not made yet'})`;
  const b = m.brief;
  if (!b) return `${roster} ${head} · no brief yet. ${BRIEF_FIRST}${m.found?.length ? ` · pictures you found, on the card: ${m.found.map((p) => p.file).join(', ')}` : ''}`;
  const status = b.status === 'agreed' ? 'brief AGREED by them' : `brief waiting for their agreement${b.editedByPerson ? ' — THEY EDITED IT, work from their version' : ''}. ${BRIEF_FIRST}`;
  const art = (m.references?.length ? ` · their art in references/: ${m.references.join(', ')}` : '')
    + (m.found?.length ? ` · pictures you found, on the card: ${m.found.map((p) => p.file).join(', ')}` : '')
    + (m.clips?.length ? ` · ANIMATIONS, each with its own clip brief: ${m.clips.map((c) => `"${c.clip}" (${c.status === 'agreed' ? `AGREED${c.made ? ', made' : ''}` : 'waiting for their agreement'}${c.editedByPerson ? ', THEY EDITED IT, work from their version' : ''}: ${c.fields.map((f) => `${f.label}: ${f.value}`).join('; ')})`).join(' · ')}` : '');
  const opt = m.options;
  const waiting = !opt ? '' : opt.picked === undefined
    ? ` · OPTIONS ON THE STAGE waiting for their pick: ${opt.question} (${opt.items.map((o) => `"${o.label}"`).join(', ')})`
    : ` · THEY CHOSE "${opt.items[opt.picked]?.label}", which is the model now; the other versions are still there: ${opt.items.filter((_, i) => i !== opt.picked).map((o) => `"${o.label}"`).join(', ')}`;
  const finals = m.finals?.length ? ` · marked final: ${groupFinals(m.finals).map(({ item, files }) => files.length > 1 ? `${item.file} (${files.length} files: every size or version of it)` : item.file).join(', ')}` : '';
  const designs = (m.versions?.length ?? 0) > 1 ? ` · designs on their tiles: ${m.versions!.map((d, i) => `${String.fromCharCode(65 + i)} = ${d}`).join(', ')}${m.main ? ` · THEIR MAIN DESIGN: ${m.main}` : ''}` : '';
  return `${roster} ${head} · ${status}${art}${finals}${designs}${waiting} · ${b.fields.map((f) => `${f.label}: ${f.value}`).join(' · ')}`;
}

const BORDER = 'rgba(255,255,255,0.08)';
/** The checker that means "transparent here", behind images in the studio. */
const CHECKER: CSSProperties = {
  backgroundColor: '#5c5c66',
  backgroundImage: 'linear-gradient(45deg, #7a7a84 25%, transparent 25%, transparent 75%, #7a7a84 75%), linear-gradient(45deg, #7a7a84 25%, transparent 25%, transparent 75%, #7a7a84 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 8px 8px',
};
const btn = (primary = false): CSSProperties => ({
  borderRadius: 8, padding: '6px 12px', fontSize: 12, fontWeight: 500, cursor: 'pointer',
  border: `1px solid ${primary ? 'color-mix(in srgb, var(--accent) 40%, transparent)' : BORDER}`,
  background: primary ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
  color: primary ? 'var(--accent)' : '#a6adc8',
});

const pendingAgree = new Set<string>();

/** What differs between the two rooms. Everything else — the brief card, the
 *  agreement, the picker — is one component, so the rules cannot drift. */
const ROOMS = {
  blender: {
    listed: 'models_list',
    titleKey: 'dash.studio.model.title', title: 'Blender (Headless)',
    subtitleKey: 'dash.studio.model.subtitle', subtitle: 'Built in Blender on your computer — free. The brief comes first: Ava researches it, you agree it, then you build it together.',
    openKey: 'library.model.open_in_blender', open: 'Open in Blender',
    emptySub: 'Pick what you\u2019re making, then tell Ava what you want to see. She researches the rest and puts a brief here for you to question and agree before anything is built.',
  },
  gimp: {
    listed: 'image_work_list',
    titleKey: 'dash.studio.gimp.title', title: 'GIMP (Headless)',
    subtitleKey: 'dash.studio.gimp.subtitle', subtitle: 'Made in GIMP on your computer — free. The brief comes first, and you keep layered files you can open and change yourself.',
    openKey: 'library.gimp.open_in_gimp', open: 'Open in GIMP',
    emptySub: 'Logos, icons, game UI, sprites, textures, web graphics. She\u2019ll put a brief here for you to question and agree before anything is made.',
  },
} as const;

export function ModelRoom({ tool = 'blender', busy = false, startFresh = false, onActiveModel, onRoster }: { tool?: keyof typeof ROOMS; busy?: boolean; startFresh?: boolean; onActiveModel: (m: IdeModel | null) => void; onRoster?: (names: string[]) => void }) {
  // The Library folders this piece can be filed into (Phase 3).
  const { folders: libraryFolders, plans: libraryPlans } = useLibraryFolders();
  const room = ROOMS[tool];
  const live = useBlenderLive();
  const [models, setModels] = useState<IdeModel[] | null>(null);
  // A design opened from the Library comes straight to the stage.
  const [picked, setPicked] = useState<string | null>(() => {
    if (tool !== 'gimp') return null;
    try {
      const slug = sessionStorage.getItem('ava-open-work');
      sessionStorage.removeItem('ava-open-work');
      return slug;
    } catch { return null; }
  });

  // The stage is cleared by New brief, and stays clear until a new piece of
  // work appears. A slug we have not seen comes forward by itself, even if an
  // older piece was picked in the dropdown: that pick used to stick and hide it.
  const [fresh, setFresh] = useState(startFresh);
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!models) { known.current = null; return; }
    const seen = known.current;
    if (seen && models.some((m) => !seen.has(m.slug))) { setPicked(null); setFresh(false); }
    known.current = new Set(models.map((m) => m.slug));
  }, [models]);
  // The are-you-sure, tied to one slug so it can never carry over to another
  // piece if the stage changes while it is open.
  const [confirming, setConfirming] = useState<string | null>(null);
  const startNew = () => {
    setFresh(true);
    window.dispatchEvent(new CustomEvent('ava-design-new'));
  };
  const [note, setNote] = useState<string | null>(null);
  /** The model their Blender has open with unsaved work, after a click that would have replaced it. */
  const [unsaved, setUnsaved] = useState<string | null>(null);
  /** A version they are looking at again, after choosing one. */
  const [option, setOption] = useState<number | null>(null);

  useEffect(() => {
    const sc = getSidecar();
    const handler = (e: SidecarEvent) => {
      if (e.event === room.listed) setModels(((e as unknown as { models?: IdeModel[] }).models) ?? []);
      if (e.event === 'image_art_added') sayToAva(`I've added my art: ${(e as unknown as { file: string }).file}. ${tool === 'gimp' ? 'Use it to test the work against.' : 'Have a look at it.'}`);
      // Said only once it has happened: their Blender may be holding the file.
      if (e.event === 'model_replaced') {
        const r = e as unknown as { picked?: string; step?: number };
        setUnsaved(null); setOption(null);
        sayToAva(r.picked ? `I pick "${r.picked}".` : `I've gone back to step ${r.step}.${studioTalkOn() ? '' : ' Carry on from there.'}`);
      }
      if (e.event === 'model_unsaved_in_blender') setUnsaved((e as unknown as { slug: string }).slug);
      if (e.event === 'model_action_result') {
        const r = e as unknown as { ok: boolean; error?: string };
        setNote(r.ok ? null : r.error ?? null);
      }
    };
    sc.onAny(handler);
    setModels(null);
    (tool === 'gimp' ? sc.listImageWork() : sc.listModels()).catch(() => setModels([]));
    return () => { sc.offAny(handler); };
  }, [tool, room]);

  const active = useMemo(() => (models?.length && !fresh ? models.find((m) => m.slug === picked) ?? models[0] : null), [models, picked, fresh]);
  useEffect(() => { onActiveModel(active); }, [active, onActiveModel]);
  // A step they've clicked to look at. Only the look: nothing changes until
  // they choose to go back to it.
  const [viewing, setViewing] = useState<number | null>(null);
  // A design they've clicked: what to do with it is their choice, on this tile.
  const [choosing, setChoosing] = useState<string | null>(null);
  const [confirmingVersion, setConfirmingVersion] = useState(false);
  useEffect(() => { setConfirmingVersion(false); }, [choosing]);
  useEffect(() => { setViewing(null); setOption(null); setUnsaved(null); }, [active?.slug, active?.history?.length]);
  const latestStep = active?.history?.[active.history.length - 1]?.number;
  const latestLabel = active?.history?.[active.history.length - 1]?.label;
  const lookingAt = viewing !== null && viewing !== latestStep ? active?.history?.find((s) => s.number === viewing) : undefined;
  const version = active?.versions?.find((n) => n === choosing);
  const versionLetter = (name: string) => String.fromCharCode(65 + (active?.versions?.indexOf(name) ?? 0));
  const onVersion = (action: 'main' | 'keep' | 'delete', name: string) => {
    getSidecar().imageVersion(active!.slug, name, action).catch(() => {});
    setChoosing(null);
    if (action === 'main') sayToAva(`I've chosen design ${versionLetter(name)}, "${name}", as the main design.`);
  };
  const versionPath = (name: string) => `${active?.folder}/${name}.png`;
  const goBack = (number: number) => {
    if (tool !== 'gimp') { getSidecar().restoreModelStep(active!.slug, number).catch(() => {}); return; }
    getSidecar().restoreImageStep(active!.slug, number).catch(() => {});
    sayToAva(`I've gone back to step ${number}.${studioTalkOn() ? '' : ' Carry on from there.'}`);
  };
  const pickOption = (index: number) => { getSidecar().pickModelOption(active!.slug, active!.options!.set!, index).catch(() => {}); };
  // 3D versions: on the stage until one is chosen, then on a strip below the model.
  const turnable = tool === 'blender' ? active?.options ?? undefined : undefined;
  const again = turnable?.picked !== undefined && option !== null && option !== turnable.picked ? turnable.items[option] : undefined;
  useEffect(() => { if (models) onRoster?.(models.map((m) => m.name)); }, [models, onRoster]);
  // A brief waiting for them: slide the chat down so the card has the room.
  // Agreeing sends a message to Ava, and that brings the chat back up.
  const waiting = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!models) return;
    const before = waiting.current;
    const proposed = models.filter((m) => m.brief?.status === 'proposed');
    waiting.current = new Set(proposed.map((m) => JSON.stringify(m.brief)));
    if (!before) return;
    // Same name re-proposed is the same slug, so nothing else notices: bring it
    // to the stage here, or the piece already showing stays in its place.
    const changed = proposed.find((m) => !before.has(JSON.stringify(m.brief)));
    if (!changed) return;
    setPicked(changed.slug);
    setFresh(false);
    window.dispatchEvent(new CustomEvent('ava-design-card'));
  }, [models]);
  // The file watcher can miss a change, so ask again each time she finishes.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) { const sc = getSidecar(); (tool === 'gimp' ? sc.listImageWork() : sc.listModels()).catch(() => {}); }
    wasBusy.current = busy;
  }, [busy, tool]);

  // Changes made straight in Blender (his call, 18 Dec 2026): checked when the
  // room loads and on Refresh. The check saves each changed model as a step and
  // remakes its Library cards. Not while Ava works: she is changing the files.
  const [outside, setOutside] = useState<{ running: boolean; slug?: string; said?: string; bad?: boolean; asked?: boolean }>({ running: false });
  const checkWanted = useRef(tool === 'blender');
  const checkNow = (asked: boolean) => {
    setOutside({ running: true, asked });
    getSidecar().checkOutsideChanges().catch(() => setOutside({ running: false }));
  };
  useEffect(() => {
    if (checkWanted.current && !busy) { checkWanted.current = false; checkNow(false); }
  }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (tool !== 'blender') return;
    const handler = (ev: SidecarEvent) => {
      if (ev.event !== 'outside_check') return;
      const e = ev as unknown as { state: string; slug?: string; error?: string; changed?: Array<{ name: string; ok: boolean; error?: string }> };
      if (e.state === 'running') { setOutside((o) => ({ ...o, running: true, slug: e.slug })); return; }
      const changed = e.changed ?? [];
      const failed = changed.find((c) => !c.ok);
      const done = changed.filter((c) => c.ok).map((c) => `“${c.name}”`);
      setOutside((o) => {
        const said = e.error ? String(e.error)
          : failed ? tt('dash.studio.refresh_failed', 'Couldn’t pick up the changes to “{name}”: {error}').replace('{name}', failed.name).replace('{error}', failed.error ?? '')
          : done.length ? tt('dash.studio.refresh_done', 'Picked up the changes made in Blender to {names}.').replace('{names}', done.join(', '))
          : o.asked ? tt('dash.studio.refresh_none', 'No changes made outside the room.') : undefined;
        return { running: false, said, bad: !!(e.error || failed) };
      });
    };
    const sc = getSidecar();
    sc.onAny(handler);
    return () => { sc.offAny(handler); };
  }, [tool]);
  // A passing note goes by itself; a problem stays until the next check.
  useEffect(() => {
    if (!outside.said || outside.bad) return;
    const t = setTimeout(() => setOutside((o) => (o.running ? o : { running: false })), 8000);
    return () => clearTimeout(t);
  }, [outside.said, outside.bad]);
  const outsideName = outside.slug ? models?.find((m) => m.slug === outside.slug)?.name ?? outside.slug : null;

  // Going back rewrites preview.png at the same path, so the step counts.
  const v = `${active?.updatedAt ?? ''}.${latestStep ?? 0}`;
  const addArt = async (slug: string) => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({ multiple: false, title: tt('dash.studio.add_art', 'Add your art'), filters: [tool === 'gimp' ? { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] } : { name: 'Pictures and models', extensions: ['png', 'jpg', 'jpeg', 'webp', 'tga', 'exr', 'hdr', 'glb', 'fbx', 'obj'] }] });
      if (typeof picked === 'string') await (tool === 'gimp' ? getSidecar().addImageArt(slug, picked) : getSidecar().addModelArt(slug, picked));
    } catch { /* dialog unavailable or cancelled */ }
  };
  return (
    <div style={{ flex: 1, minHeight: 0, padding: '20px 24px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ marginBottom: 12, display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 style={{ fontSize: 17, fontWeight: 400, color: '#cdd6f4', margin: 0 }}>{tool === 'blender' ? blenderRoomName(live.wanted) : tt(room.titleKey, room.title)}</h2>
          <p style={{ fontSize: 12, color: '#8b8398', margin: '2px 0 0' }}>
            {tt(room.subtitleKey, room.subtitle)}
          </p>
          {tool === 'blender' && live.wanted && (
            <p style={{ fontSize: 11.5, color: '#a6adc8', margin: '4px 0 0', display: 'flex', alignItems: 'center', gap: 6 }} role="status" aria-live="polite">
              <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 999, background: live.busy ? '#fbbf24' : live.state === 'ready' ? '#34d399' : live.state === 'error' ? '#f87171' : '#fbbf24' }} />
              {blenderLiveLine(live)}
              {(live.state === 'needs-uv' || live.state === 'needs-server') && !live.busy && (
                <button onClick={() => window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text: tt('dash.studio.live.setup_ask', 'Please set up MCP for Blender for me.') } }))} disabled={busy}
                  style={{ ...btn(true), marginLeft: 4, padding: '2px 8px', fontSize: 11 }}>
                  {tt('dash.studio.live.setup_button', 'Set up')}
                </button>
              )}
              {live.state === 'ready' && live.addonBehind && !live.busy && (
                <button onClick={() => window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text: tt('dash.studio.live.update_ask', 'Please update the MCP add-on in my Blender.') } }))} disabled={busy}
                  style={{ ...btn(true), marginLeft: 4, padding: '2px 8px', fontSize: 11 }}>
                  {tt('dash.studio.live.update_button', 'Update')}
                </button>
              )}
            </p>
          )}
          {tool === 'blender' && (outside.running || outside.said) && (
            <p style={{ fontSize: 11.5, color: outside.bad ? '#f87171' : '#a6adc8', margin: '4px 0 0', display: 'flex', alignItems: 'center', gap: 6 }} role="status" aria-live="polite">
              {outside.running && <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 999, background: '#fbbf24' }} />}
              {outside.running
                ? (outsideName
                  ? tt('dash.studio.refresh_updating', 'Picking up the changes to “{name}”…').replace('{name}', outsideName)
                  : tt('dash.studio.refresh_checking', 'Checking for changes made in Blender…'))
                : outside.said}
            </p>
          )}
        </div>
        {tool === 'blender' && (
          <button
            onClick={() => checkNow(true)}
            disabled={outside.running || busy || live.busy}
            title={busy ? tt('dash.studio.refresh_busy', 'Ava is working. Refresh when she has finished.') : tt('dash.studio.refresh_tip', 'Check for changes made straight in Blender, and bring them into the room and the Library')}
            aria-label={tt('dash.studio.refresh', 'Refresh')}
            style={{ ...btn(), flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6, ...(outside.running || busy || live.busy ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
            </svg>
            {tt('dash.studio.refresh', 'Refresh')}
          </button>
        )}
        {tool === 'blender' && (
          <div style={{ flexShrink: 0, display: 'inline-flex', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, padding: 2, fontSize: 12 }} role="radiogroup" aria-label={tt('dash.studio.live.how', 'How Ava works in Blender')}>
            {([false, true] as const).map((on) => (
              <button
                key={String(on)}
                role="radio"
                aria-checked={live.wanted === on}
                disabled={live.busy || busy}
                onClick={() => { if (live.wanted !== on) setBlenderLive(on); }}
                title={on ? tt('dash.studio.live.mcp_tip', 'Ava works in your open Blender, through Blender’s official MCP add-on, while you watch') : tt('dash.studio.live.headless_tip', 'Ava builds in Blender with no window')}
                style={{ border: 'none', borderRadius: 6, padding: '4px 10px', fontWeight: 500, cursor: live.busy || busy ? 'default' : 'pointer', opacity: live.busy || busy ? 0.5 : 1, background: live.wanted === on ? 'color-mix(in srgb, var(--accent) 15%, transparent)' : 'transparent', color: live.wanted === on ? 'var(--accent)' : '#a6adc8' }}
              >
                {on ? tt('dash.studio.live.mcp', 'MCP') : tt('dash.studio.live.headless', 'Headless')}
              </button>
            ))}
          </div>
        )}
        {active && (
          <button style={{ ...btn(), flexShrink: 0 }} onClick={() => { void addArt(active.slug); }}>{tt('dash.studio.add_art', 'Add your art')}</button>
        )}
        {!!models?.length && !fresh && (
          <button style={{ ...btn(true), flexShrink: 0 }} onClick={startNew}>{tt('dash.studio.new_brief', 'New brief')}</button>
        )}
        {active && (
          <button style={{ ...btn(), flexShrink: 0, color: '#f87171', borderColor: 'rgba(239,68,68,0.4)', ...(busy ? { opacity: 0.4, cursor: 'not-allowed' } : {}) }} disabled={busy} title={busy ? tt('dash.studio.delete_busy', 'Ava is working. Wait for her to finish, or stop her, to delete this.') : undefined} onClick={() => setConfirming(active.slug)}>{tt('library.delete', 'Delete')}</button>
        )}
        {models && (models.length > 1 || (fresh && models.length > 0)) && (
          <Select
            size="sm"
            style={{ width: 220, flexShrink: 0 }}
            title={tt('dash.studio.model.pick', 'Model')}
            value={active?.slug ?? ''}
            onChange={(slug) => { if (slug) { setPicked(slug); setFresh(false); } }}
            options={[
              ...(fresh ? [{ value: '', label: tt('dash.studio.new_brief', 'New brief') }] : []),
              ...models.map((m) => ({ value: m.slug, label: m.name })),
            ]}
          />
        )}
      </div>
      {active && unsaved === active.slug && (
        <p role="alert" style={{ flexShrink: 0, fontSize: 12, color: '#cdd6f4', margin: '0 0 12px', borderRadius: 8, border: '1px solid rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.1)', padding: '8px 12px' }}>
          {tt('dash.studio.blender_unsaved', 'This model is open in Blender with changes that aren’t saved. Save it there first, then try again.')}
        </p>
      )}
      {note && <p style={{ fontSize: 12, color: '#f38ba8', margin: '0 0 8px' }}>{note}</p>}
      <MissingApp tool={tool} busy={busy} />

      {active && confirming === active.slug && !busy && (
        <div style={{ marginBottom: 12, flexShrink: 0, borderRadius: 12, border: '1px solid rgba(239,68,68,0.3)', background: 'rgba(239,68,68,0.05)', padding: '12px 16px' }}>
          <p style={{ fontSize: 12, fontWeight: 500, color: '#cdd6f4', margin: 0 }}>
            {tt('dash.studio.delete_title', 'Are you sure you want to delete “{name}”?').replace('{name}', active.name)}
          </p>
          <p style={{ fontSize: 11, color: '#a6adc8', margin: '2px 0 0' }}>
            {tool === 'gimp'
              ? tt('dash.studio.gimp.delete_body', 'The brief and the whole folder are removed from disk — the layered files, their exports, saved versions and any art you added. It cannot be undone.')
              : tt('dash.studio.model.delete_body', 'The brief and the whole model folder are removed from disk — the Blender file, its exports and its saved versions. It cannot be undone.')}
          </p>
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <button style={btn()} onClick={() => setConfirming(null)}>{tt('library.cancel', 'Cancel')}</button>
            <button style={{ ...btn(), color: '#f87171', borderColor: 'rgba(239,68,68,0.6)', background: 'rgba(239,68,68,0.15)' }}
              onClick={() => { getSidecar().deleteModel(active.slug, tool).catch(() => {}); setConfirming(null); setPicked(null); }}>
              {tt('library.delete', 'Delete')}
            </button>
          </div>
        </div>
      )}

      {models === null ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#8b8398', fontSize: 12 }}>{tt('dash.studio.model.loading', 'Loading…')}</div>
      ) : !active ? (
        <div style={{ flex: 1, borderRadius: 12, border: `1px dashed ${BORDER}`, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, textAlign: 'center', padding: '0 40px' }}>
          <span style={{ fontSize: 30, opacity: 0.5 }}>{'\u{1F9CA}'}</span>
          <p style={{ fontSize: 13, color: '#a6adc8', margin: 0 }}>{tt('dash.studio.model.empty', 'Tell Ava what you want to make.')}</p>
          <p style={{ maxWidth: 440, fontSize: 12, color: '#8b8398', margin: 0, lineHeight: 1.6 }}>
            {tt(`dash.studio.${tool}.empty_sub`, room.emptySub)}
          </p>
          {tool === 'blender' && (
            // The kind comes first, then his picture: she asks what he wants to
            // see and waits for it before she researches anything.
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              <button style={btn(true)} onClick={() => sayToAva('I\u2019d like to make a prop or object.')}>{tt('dash.studio.model.kind_prop_button', 'A prop or object')}</button>
              <button style={btn(true)} onClick={() => sayToAva('I\u2019d like to make a character.')}>{tt('dash.studio.model.kind_character_button', 'A character')}</button>
              <button style={btn(true)} onClick={() => sayToAva('I\u2019d like to make an animation for one of my characters.')}>{tt('dash.studio.model.kind_animation_button', 'An animation')}</button>
            </div>
          )}
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'grid', gap: 16, overflow: 'hidden', gridTemplateColumns: 'minmax(280px, 380px) 1fr' }}>
          <BriefCard key={active.slug + (active.brief?.status ?? '') + (active.brief?.fields ?? []).map((f) => f.value).join('|')} model={active} tool={tool} />
          <div style={{ minHeight: 0, display: 'flex', flexDirection: 'column', borderRadius: 12, border: `1px solid ${BORDER}`, overflow: 'hidden' }}>
            {turnable && turnable.picked === undefined && !lookingAt ? (
              <ModelOptionsStage options={turnable} busy={busy} onPick={pickOption} />
            ) : again ? (
              <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                <LazyModelViewer fill src={fileUrl(again.glbPath, turnable!.set!)!} poster={fileUrl(again.path, turnable!.set!)} alt={again.label} />
                <div style={{ position: 'absolute', left: 12, right: 12, top: 12, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderRadius: 8, background: 'rgba(0,0,0,0.7)', padding: '8px 12px' }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: '#e7e3ee' }}>{again.label}</span>
                  <button style={btn()} onClick={() => setOption(null)}>{tt('dash.studio.step_latest', 'Back to latest')}</button>
                  <button style={{ ...btn(true), opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => pickOption(option!)}>{tt('dash.studio.version_main', 'Make this the main one')}</button>
                </div>
              </div>
            ) : tool === 'gimp' && active.options ? (
              <OptionsStage model={active} onPick={(index, label) => {
                getSidecar().pickImageOption(active.slug, index).catch(() => {});
                sayToAva(`I pick "${label}".`);
              }} />
            ) : version ? (
              <div style={{ position: 'relative', flex: 1, minHeight: 0, background: 'rgba(0,0,0,0.2)' }}>
                <img src={fileUrl(versionPath(version), v)} alt={version} style={{ ...CHECKER, position: 'absolute', inset: 16, margin: 'auto', maxWidth: 'calc(100% - 32px)', maxHeight: 'calc(100% - 32px)', objectFit: 'contain' }} />
                <div style={{ position: 'absolute', left: 12, right: 12, top: 12, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderRadius: 8, background: 'rgba(0,0,0,0.7)', padding: '8px 12px' }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: '#e7e3ee' }}>{versionLetter(version)}: {version}</span>
                  {confirmingVersion ? (
                    <>
                      <span style={{ fontSize: 12, color: '#a6adc8' }}>{tt('dash.studio.version_delete_sure', 'Delete this design for good?')}</span>
                      <button style={btn()} onClick={() => setConfirmingVersion(false)}>{tt('library.cancel', 'Cancel')}</button>
                      <button style={{ ...btn(), borderColor: 'rgba(239,68,68,0.6)', background: 'rgba(239,68,68,0.15)', color: '#f87171' }} onClick={() => onVersion('delete', version)}>{tt('library.delete', 'Delete')}</button>
                    </>
                  ) : (
                    <>
                      <button style={btn()} onClick={() => setChoosing(null)}>{tt('dash.studio.step_latest', 'Back to latest')}</button>
                      <button style={{ ...btn(), opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => setConfirmingVersion(true)}>{tt('library.delete', 'Delete')}</button>
                      {active.main !== version && <button style={{ ...btn(), opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => onVersion('keep', version)}>{tt('dash.studio.version_keep', 'Keep for later')}</button>}
                      {active.main !== version && <button style={{ ...btn(true), opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => onVersion('main', version)}>{tt('dash.studio.version_main', 'Make this the main one')}</button>}
                    </>
                  )}
                </div>
              </div>
            ) : lookingAt?.path ? (
              <div style={{ position: 'relative', flex: 1, minHeight: 0, background: 'rgba(0,0,0,0.2)' }}>
                <img src={fileUrl(lookingAt.path, lookingAt.at)} alt={lookingAt.label} style={{ ...CHECKER, position: 'absolute', inset: 16, margin: 'auto', maxWidth: 'calc(100% - 32px)', maxHeight: 'calc(100% - 32px)', objectFit: 'contain' }} />
                <div style={{ position: 'absolute', left: 12, right: 12, top: 12, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderRadius: 8, background: 'rgba(0,0,0,0.7)', padding: '8px 12px' }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: '#e7e3ee' }}>{tt('dash.studio.step', 'Step {n}').replace('{n}', String(lookingAt.number))}: {lookingAt.label}</span>
                  <button style={btn()} onClick={() => setViewing(null)}>{tt('dash.studio.step_latest', 'Back to latest')}</button>
                  <button style={{ ...btn(true), opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => goBack(lookingAt.number)}>{tt('dash.studio.step_restore', 'Go back to this')}</button>
                </div>
              </div>
            ) : active.built && tool === 'gimp' && active.previewPath ? (
              <div style={{ position: 'relative', flex: 1, minHeight: 0, background: 'rgba(0,0,0,0.2)' }}>
                <span style={{ position: 'absolute', left: 12, top: 12, zIndex: 1, maxWidth: 'calc(100% - 24px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', borderRadius: 6, background: 'rgba(0,0,0,0.7)', padding: '4px 8px', fontSize: 11, color: '#e7e3ee' }}>
                  {active.finals?.length ? tt('dash.studio.showing_final', 'Finished') : tt('dash.studio.working_on', 'Working on')}: {active.name}{latestLabel ? ` · ${latestLabel}` : ''}
                </span>
                <img src={fileUrl(active.previewPath, v)} alt={active.name} style={{ ...CHECKER, position: 'absolute', inset: 16, margin: 'auto', maxWidth: 'calc(100% - 32px)', maxHeight: 'calc(100% - 32px)' }} />
              </div>
            ) : active.built && active.glbPath ? (
              <LazyModelViewer fill src={fileUrl(active.glbPath, v)!} poster={fileUrl(active.previewPath, v)} alt={active.name} />
            ) : (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, textAlign: 'center', padding: '48px 32px' }}>
                <p style={{ fontSize: 13, color: '#a6adc8', margin: 0 }}>{tt('dash.studio.model.not_built', 'Nothing built yet.')}</p>
                <p style={{ maxWidth: 360, fontSize: 12, color: '#8b8398', margin: 0, lineHeight: 1.6 }}>
                  {active.brief?.status === 'agreed'
                    ? tt('dash.studio.model.not_built_agreed', 'The brief is agreed — Ava can start building. Each step appears here.')
                    : tt('dash.studio.model.not_built_brief', 'Once you agree the brief, Ava builds it here, step by step.')}
                </p>
              </div>
            )}
            {tool === 'gimp' && (active.versions?.length ?? 0) > 1 && (
              <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto', borderTop: `1px solid ${BORDER}`, padding: '8px 12px' }}>
                <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398' }}>{tt('dash.studio.versions', 'Designs')}</span>
                {active.versions!.map((name, i) => (
                  <button key={name} title={name} onClick={() => { setViewing(null); setChoosing(name); }}
                    style={{ position: 'relative', flexShrink: 0, height: 48, width: 64, padding: 0, overflow: 'hidden', cursor: 'pointer', background: 'transparent', borderRadius: 4, border: `1px solid ${choosing === name || active.main === name ? '#a855f7' : BORDER}` }}>
                    <img src={fileUrl(versionPath(name), v)} alt={name} style={{ ...CHECKER, height: '100%', width: '100%', objectFit: 'contain' }} />
                    <span style={{ position: 'absolute', left: 0, top: 0, borderBottomRightRadius: 4, background: 'rgba(0,0,0,0.8)', padding: '0 4px', fontSize: 10, color: '#e7e3ee' }}>{String.fromCharCode(65 + i)}{active.main === name ? ' ★' : ''}</span>
                  </button>
                ))}
              </div>
            )}
            {turnable?.picked !== undefined && (
              <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto', borderTop: `1px solid ${BORDER}`, padding: '8px 12px' }}>
                <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398' }}>{tt('dash.studio.versions', 'Designs')}</span>
                {turnable.items.map((o, i) => (
                  <button key={o.path} title={o.label} onClick={() => { setViewing(null); setOption(i === turnable.picked ? null : i); }}
                    style={{ position: 'relative', flexShrink: 0, height: 48, width: 64, padding: 0, overflow: 'hidden', cursor: 'pointer', background: 'transparent', borderRadius: 4, border: `1px solid ${(option ?? turnable.picked) === i ? '#a855f7' : BORDER}` }}>
                    <img src={fileUrl(o.path, turnable.set!)} alt={o.label} style={{ ...CHECKER, height: '100%', width: '100%', objectFit: 'contain' }} />
                    {turnable.picked === i && <span style={{ position: 'absolute', left: 0, top: 0, borderBottomRightRadius: 4, background: 'rgba(0,0,0,0.8)', padding: '0 4px', fontSize: 10, color: '#e7e3ee' }}>★</span>}
                  </button>
                ))}
              </div>
            )}
            {!!active.history?.length && (
              <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto', borderTop: `1px solid ${BORDER}`, padding: '8px 12px' }}>
                <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398' }}>{tt('dash.studio.history', 'History')}</span>
                {active.history.map((s) => (
                  <button key={s.number} title={`${tt('dash.studio.step', 'Step {n}').replace('{n}', String(s.number))}: ${s.label}`} onClick={() => { setChoosing(null); setOption(null); setViewing(s.number); }}
                    style={{ flexShrink: 0, height: 40, width: 40, padding: 0, overflow: 'hidden', cursor: 'pointer', background: 'transparent', borderRadius: 4, border: `1px solid ${(viewing ?? latestStep) === s.number ? '#a855f7' : BORDER}` }}>
                    {s.path ? <img src={fileUrl(s.path, s.at)} alt={s.label} style={{ ...CHECKER, height: '100%', width: '100%', objectFit: 'contain' }} /> : <span style={{ fontSize: 10, color: '#8b8398' }}>{s.number}</span>}
                  </button>
                ))}
              </div>
            )}
            {tool === 'gimp' && active.built && (
              <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto', borderTop: `1px solid ${BORDER}`, padding: '8px 12px' }}>
                <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398' }}>{tt('dash.studio.finals', 'Final')}</span>
                {!active.finals?.length && (
                  <span style={{ borderRadius: 999, padding: '2px 8px', fontSize: 10, fontWeight: 500, background: 'rgba(240,162,75,0.14)', color: '#f0a24b' }}>
                    {tt('dash.studio.no_final', 'No final yet')}
                  </span>
                )}
                {groupFinals(active.finals ?? []).map(({ item: f, files }) => (
                  <div key={f.file} title={files.join('\n')} style={{ position: 'relative', flexShrink: 0, paddingRight: 6, paddingTop: 6 }}>
                    {/\.(pdf|psd)$/i.test(f.file) ? (
                      <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 40, width: 40, borderRadius: 4, border: `1px solid ${BORDER}`, fontSize: 10, fontWeight: 600, color: '#8b8398' }}>{f.file.split('.').pop()!.toUpperCase()}</span>
                    ) : (
                      <img src={fileUrl(f.path, v)} alt={f.file} style={{ ...CHECKER, height: 40, width: 40, objectFit: 'contain', borderRadius: 4, border: `1px solid ${BORDER}` }} />
                    )}
                    {files.length > 1 && <span style={{ position: 'absolute', right: 6, bottom: 0, borderRadius: '4px 0 0 0', background: 'rgba(0,0,0,0.8)', color: '#e8e4f0', padding: '0 4px', fontSize: 10 }}>{files.length}</span>}
                    <button aria-label={tt('dash.studio.finals_remove', 'Remove from finals')} title={tt('dash.studio.finals_remove', 'Remove from finals')}
                      onClick={() => { getSidecar().removeImageFinal(active.slug, files).catch(() => {}); }}
                      style={{ position: 'absolute', top: 0, right: 0, width: 16, height: 16, padding: 0, lineHeight: '14px', borderRadius: 999, border: 'none', background: 'rgba(0,0,0,0.8)', color: '#fff', fontSize: 10, cursor: 'pointer' }}>×</button>
                  </div>
                ))}
              </div>
            )}
            {active.built && (
              <div style={{ flexShrink: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderTop: `1px solid ${BORDER}`, padding: '8px 12px' }}>
                <button style={btn(true)} onClick={() => (tool === 'gimp' ? getSidecar().openWorkInGimp(active.slug) : getSidecar().openModelInBlender(active.slug)).catch(() => {})}>{tt(room.openKey, room.open)}</button>
                <button style={btn()} onClick={() => revealItemInDir(active.folder).catch(() => {})}>{tt('library.model.open_folder', 'Open folder')}</button>
                {/* Which Library folders (packs) this piece is in — file it without leaving the room. */}
                {active.creativeId && <FolderPicker folders={libraryFolders} itemRef={`creative:${active.creativeId}`} />}
                <PlanChip folders={libraryFolders} plans={libraryPlans} creativeId={active.creativeId} />
                <span style={{ marginLeft: 'auto', fontSize: 11, color: '#8b8398' }}>
                  {[typeof active.imageCount === 'number' ? `${active.imageCount} image${active.imageCount === 1 ? '' : 's'}` : '',
                    active.references?.length ? tt('dash.studio.art_count', 'Your art: {count}').replace('{count}', String(active.references.length)) : '',
                    active.sizeM?.length === 3 ? `${active.sizeM.map((n) => +n.toFixed(2)).join(' × ')} m` : '',
                    typeof active.triangles === 'number' ? `${active.triangles.toLocaleString()} tris` : ''].filter(Boolean).join(' · ')}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Versions of a 3D model: each one turns, so the choice has its own button. */
function ModelOptionsStage({ options, busy, onPick }: { options: NonNullable<IdeModel['options']>; busy: boolean; onPick: (index: number) => void }) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto', padding: 16, gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <p style={{ minWidth: 0, flex: 1, fontSize: 13, color: '#cdd6f4', margin: 0 }}>{options.question}</p>
        <span style={{ flexShrink: 0, borderRadius: 999, padding: '2px 8px', fontSize: 10, fontWeight: 500, background: 'rgba(240,162,75,0.14)', color: '#f0a24b' }}>
          {tt('dash.studio.model.proposed', 'Waiting for you')}
        </span>
      </div>
      <div style={{ display: 'grid', flex: 1, gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gridAutoRows: 'minmax(340px, 1fr)' }}>
        {options.items.map((o, i) => (
          <div key={o.path} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden', borderRadius: 12, border: `1px solid ${BORDER}` }}>
            <LazyModelViewer fill src={fileUrl(o.glbPath, options.set!)!} poster={fileUrl(o.path, options.set!)} alt={o.label} />
            <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 6, borderTop: `1px solid ${BORDER}`, padding: 10 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 500, color: '#cdd6f4' }}>{o.label}</span>
                {typeof o.triangles === 'number' && <span style={{ flexShrink: 0, fontSize: 11, color: '#8b8398' }}>{o.triangles.toLocaleString()} tris</span>}
              </div>
              {o.note && <span style={{ fontSize: 11, color: '#8b8398', lineHeight: 1.6 }}>{o.note}</span>}
              <button style={{ ...btn(true), alignSelf: 'flex-start', padding: '4px 12px', opacity: busy ? 0.4 : 1, cursor: busy ? 'not-allowed' : 'pointer' }} disabled={busy} onClick={() => onPick(i)} aria-label={`${tt('dash.studio.version_main', 'Make this the main one')}: ${o.label}`}>
                {tt('dash.studio.version_main', 'Make this the main one')}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Versions Ava put on the stage: they choose by eye, and the click is the answer. */
function OptionsStage({ model, onPick }: { model: IdeModel; onPick: (index: number, label: string) => void }) {
  const options = model.options!;
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto', padding: 16, gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <p style={{ minWidth: 0, flex: 1, fontSize: 13, color: '#cdd6f4', margin: 0 }}>{options.question}</p>
        <span style={{ flexShrink: 0, borderRadius: 999, padding: '2px 8px', fontSize: 10, fontWeight: 500, background: 'rgba(240,162,75,0.14)', color: '#f0a24b' }}>
          {tt('dash.studio.model.proposed', 'Waiting for you')}
        </span>
      </div>
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        {options.items.map((o, i) => (
          <button key={o.path} onClick={() => onPick(i, o.label)}
            style={{ display: 'flex', flexDirection: 'column', gap: 8, borderRadius: 12, border: `1px solid ${BORDER}`, padding: 10, textAlign: 'left', background: 'transparent', cursor: 'pointer' }}>
            <img src={fileUrl(o.path, model.updatedAt)} alt={o.label} style={{ ...CHECKER, width: '100%', maxHeight: 280, objectFit: 'contain', borderRadius: 8 }} />
            <span style={{ fontSize: 12, fontWeight: 500, color: '#cdd6f4' }}>{o.label}</span>
            {o.note && <span style={{ fontSize: 11, color: '#8b8398', lineHeight: 1.6 }}>{o.note}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

const pendingClipAgree = new Set<string>();
const CLIP_LABEL: Record<string, [string, string]> = {
  picture: ['dash.studio.model.field.picture', 'What you want to see'],
  feel: ['dash.studio.model.clip_field.feel', 'The feel'],
  loops: ['dash.studio.model.clip_field.loops', 'Loops or once'],
  travel: ['dash.studio.model.clip_field.travel', 'On the spot or moving'],
  reference: ['dash.studio.model.clip_field.reference', 'Reference'],
  beats: ['dash.studio.model.clip_field.beats', 'Beats (rough timing)'],
};
const clipLabel = (f: { key: string; label: string }) => (CLIP_LABEL[f.key] ? tt(CLIP_LABEL[f.key][0], CLIP_LABEL[f.key][1]) : f.label);
type IdeClip = NonNullable<IdeModel['clips']>[number];

/** A character's animations: each its own brief, his picture first, agreed on its own. */
function ClipBriefs({ model }: { model: IdeModel }) {
  const clips = model.clips ?? [];
  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <p style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398', margin: 0 }}>{tt('dash.studio.model.clips_title', 'Animations')}</p>
        <button style={{ ...btn(), marginLeft: 'auto', padding: '2px 8px', fontSize: 10.5 }} onClick={() => sayToAva(`I'd like a new animation for "${model.name}".`)}>
          {tt('dash.studio.model.clip_new', 'New animation')}
        </button>
      </div>
      <p style={{ fontSize: 10.5, fontStyle: 'italic', color: '#8b8398', margin: '2px 0 0', lineHeight: 1.4 }}>{tt('dash.studio.model.clips_wip', 'Work in progress: character animation is being actively tuned.')}</p>
      {clips.length === 0
        ? <p style={{ fontSize: 11, color: '#8b8398', margin: '4px 0 0', lineHeight: 1.4 }}>{tt('dash.studio.model.clips_none', 'No animations yet. Ask Ava for one — she’ll ask what you want to see first.')}</p>
        : <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {clips.map((c) => <ClipBriefRow key={c.clip + c.status + c.fields.map((f) => f.value).join('|')} model={model} clip={c} />)}
          </div>}
    </div>
  );
}

function ClipBriefRow({ model, clip }: { model: IdeModel; clip: IdeClip }) {
  const id = `${model.slug}/${clip.clip}`;
  useEffect(() => {
    if (clip.status === 'agreed' && pendingClipAgree.delete(id)) {
      sayToAva(`I've agreed the brief for the "${clip.clip}" animation${studioTalkOn() ? '.' : ' — go ahead and make it.'}`);
    }
  }, [clip.status, id, clip.clip]);
  const [open, setOpen] = useState(clip.status !== 'agreed');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(clip.fields.map((f) => [f.key, f.value])));
  const agreed = clip.status === 'agreed';
  const save = () => {
    const changed = clip.fields.filter((f) => (draft[f.key] ?? '').trim() !== f.value).map((f) => clipLabel(f).toLowerCase());
    getSidecar().saveClipBrief(model.slug, clip.clip, draft).catch(() => {});
    setEditing(false);
    if (changed.length) sayToAva(`I've edited the brief for the "${clip.clip}" animation — I changed ${changed.join(', ')}. Have a look at my version.`);
  };
  const chip = agreed && clip.made
    ? { text: clip.madeOn ? tt('dash.studio.model.clip_made_on', 'Made on {who} (stand-in)').replace('{who}', clip.madeOn) : tt('dash.studio.model.clip_made', 'Made'), style: { background: 'rgba(96,165,250,0.14)', color: '#60a5fa' } }
    : agreed
    ? { text: tt('dash.studio.model.agreed', 'Agreed'), style: { background: 'rgba(52,211,153,0.12)', color: '#34d399' } }
    : { text: tt('dash.studio.model.proposed', 'Waiting for you'), style: { background: 'rgba(240,162,75,0.14)', color: '#f0a24b' } };
  return (
    <div style={{ borderRadius: 8, border: `1px solid ${BORDER}` }}>
      <button onClick={() => setOpen((o) => !o)} style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '6px 10px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left' }}>
        <span style={{ fontSize: 10, color: '#8b8398' }}>{open ? '\u25BE' : '\u25B8'}</span>
        <span style={{ fontSize: 12, color: '#cdd6f4' }}>{clip.clip}</span>
        <span style={{ marginLeft: 'auto', borderRadius: 999, padding: '2px 8px', fontSize: 10, fontWeight: 500, ...chip.style }}>{chip.text}</span>
      </button>
      {open && (
        <div style={{ borderTop: `1px solid ${BORDER}`, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {clip.fields.map((f) => (
            <div key={f.key} style={f.key === 'picture' ? { borderRadius: 6, border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)', background: 'color-mix(in srgb, var(--accent) 5%, transparent)', padding: '6px 8px' } : undefined}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{clipLabel(f)}</p>
                {f.key === 'picture' && <span style={{ marginLeft: 'auto', fontSize: 10, color: '#8b8398' }}>{tt('dash.studio.model.your_words', 'Your words')}</span>}
              </div>
              {editing
                ? <textarea value={draft[f.key] ?? ''} onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                    rows={f.key === 'beats' ? Math.min(8, Math.max(3, (draft[f.key] ?? '').split('\n').length + 1)) : Math.min(4, Math.max(1, Math.ceil((draft[f.key]?.length ?? 0) / 42)))}
                    style={{ marginTop: 2, width: '100%', boxSizing: 'border-box', resize: 'vertical', borderRadius: 6, border: `1px solid ${BORDER}`, background: 'var(--bg-input, #1e1b2e)', color: '#cdd6f4', fontSize: 12, padding: '4px 8px', fontFamily: 'inherit' }} />
                : <p style={{ fontSize: 12, color: '#cdd6f4', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{f.value || '—'}</p>}
            </div>
          ))}
          {clip.reasoning && !editing && (
            <div style={{ borderRadius: 6, background: 'rgba(255,255,255,0.04)', padding: '6px 8px' }}>
              <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{tt('dash.studio.model.reasoning', 'Ava’s reasoning')}</p>
              <p style={{ fontSize: 11.5, color: '#a6adc8', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{clip.reasoning}</p>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            {editing ? (
              <>
                <button style={btn(true)} onClick={save}>{tt('dash.studio.model.save', 'Save changes')}</button>
                <button style={btn()} onClick={() => setEditing(false)}>{tt('dash.studio.model.cancel', 'Cancel')}</button>
              </>
            ) : (
              <>
                {!agreed && (
                  <button style={btn(true)} onClick={() => { pendingClipAgree.add(id); getSidecar().agreeClipBrief(model.slug, clip.clip).catch(() => {}); }}>
                    {tt('dash.studio.model.clip_agree', 'Agree this animation')}
                  </button>
                )}
                <button style={btn()} onClick={() => setEditing(true)}>{tt('dash.studio.model.edit', 'Edit')}</button>
                {clip.editedByPerson && !agreed && <span style={{ fontSize: 10.5, color: '#8b8398' }}>{tt('dash.studio.model.edited_hint', 'You edited this — agree it when it’s right.')}</span>}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Pictures Ava found: what she is aiming at, credited. He opens the source, or takes one off. */
function FoundPictures({ model, room = 'blender' }: { model: IdeModel; room?: 'blender' | 'gimp' }) {
  const found = model.found ?? [];
  const [over, setOver] = useState<string | null>(null);
  if (!found.length) return null;
  const open = (url: string) => { if (url) void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url)).catch(() => {}); };
  return (
    <div style={{ marginTop: 4 }}>
      <p style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398', margin: 0 }}>{tt('dash.studio.model.found_title', 'Pictures Ava found')}</p>
      <p style={{ fontSize: 10.5, color: '#8b8398', margin: '2px 0 0', lineHeight: 1.4 }}>{tt('dash.studio.model.found_hint', 'What she is working from. Take off any that are wrong — your own art comes first.')}</p>
      <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
        {found.map((p) => (
          <div key={p.file} onMouseEnter={() => setOver(p.file)} onMouseLeave={() => setOver(null)}
            style={{ position: 'relative', borderRadius: 6, border: `1px solid ${BORDER}`, overflow: 'hidden', background: 'rgba(255,255,255,0.03)' }}>
            <button onClick={() => open(p.page)} title={`${p.title}\n${p.author} · ${p.licence} · ${p.source}`}
              style={{ display: 'block', width: '100%', aspectRatio: '1 / 1', padding: 0, border: 'none', background: 'none', cursor: p.page ? 'pointer' : 'default' }}>
              <img src={fileUrl(p.path, p.at)} alt={p.title} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
            </button>
            {over === p.file && (
              <button onClick={() => { getSidecar().removeFoundPicture(model.slug, p.file, room).catch(() => {}); }}
                aria-label={tt('dash.studio.model.found_remove', 'Take this picture off')} title={tt('dash.studio.model.found_remove', 'Take this picture off')}
                style={{ position: 'absolute', right: 4, top: 4, width: 20, height: 20, borderRadius: 999, border: 'none', background: 'rgba(0,0,0,0.7)', color: '#fff', fontSize: 11, cursor: 'pointer', lineHeight: '20px', padding: 0 }}>
                ×
              </button>
            )}
            <p title={`${p.author} · ${p.licence}`} style={{ margin: 0, padding: '2px 4px', fontSize: 9.5, color: '#8b8398', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {p.licence === 'unknown' ? tt('dash.studio.model.found_look_only', 'Licence unknown — look only') : p.licence}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

function BriefCard({ model, tool }: { model: IdeModel; tool: keyof typeof ROOMS }) {
  const brief = model.brief;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries((brief?.fields ?? []).map((f) => [f.key, f.value])));

  // Tell Ava only once the agreement is on disk — the sidecar confirms by
  // sending the models back with this brief 'agreed' (this card remounts on
  // that). Said first, her turn could reach the build tool before it can see
  // the agreement, and it would refuse.
  useEffect(() => {
    if (brief?.status === 'agreed' && pendingAgree.delete(model.slug)) {
      sayToAva(`I've agreed the brief for "${model.name}"${studioTalkOn() ? '.' : ' — go ahead and start.'}`);
    }
  }, [brief?.status, model.slug, model.name]);

  const card: CSSProperties = { minHeight: 0, borderRadius: 12, border: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', overflow: 'hidden' };
  const label: CSSProperties = { fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1.2, color: '#8b8398', margin: 0 };

  if (!brief) {
    return (
      <div style={{ ...card, padding: 16, gap: 8 }}>
        <p style={label}>{tt('dash.studio.model.brief', 'The brief')}</p>
        <p style={{ fontSize: 12, color: '#a6adc8', margin: 0 }}>{tt('dash.studio.model.brief_none', 'Ava hasn’t proposed a brief for this model yet.')}</p>
        <div style={{ minHeight: 0, overflowY: 'auto' }}><FoundPictures model={model} room={tool === 'gimp' ? 'gimp' : 'blender'} /></div>
      </div>
    );
  }

  const agreed = brief.status === 'agreed';
  // His picture at the top, in his words; everything below is Ava's research
  // and proposal. Blender briefs, and GIMP's since 19 Dec 2026 (plan G1).
  const modelBrief = tool === 'blender';
  const picture = brief.fields.find((f) => f.key === 'picture');
  // What they like in something they named is theirs too, and sits with their picture.
  const theirs = brief.fields.filter((f) => f.key === 'picture' || f.key === 'inspired_by');
  const rest = brief.fields.filter((f) => !theirs.includes(f));
  const labelOf = (f: { key: string; label: string }) => !modelBrief ? (['picture', 'inspired_by', 'style_reading', 'made_yours'].includes(f.key) ? tt(`dash.studio.model.field.${f.key}`, f.label) : f.label)
    : tt(`dash.studio.model.field.${brief.kind === 'character' && (f.key === 'what' || f.key === 'movement') ? `character_${f.key}` : !brief.kind && f.key === 'movement' ? 'movement_any' : f.key}`, f.label);
  const fieldInput = (key: string) => (
    <textarea value={draft[key] ?? ''} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
      rows={Math.min(4, Math.max(1, Math.ceil((draft[key]?.length ?? 0) / 42)))}
      style={{ marginTop: 2, width: '100%', boxSizing: 'border-box', resize: 'vertical', borderRadius: 6, border: `1px solid ${BORDER}`, background: 'var(--bg-input, #1e1b2e)', color: '#cdd6f4', fontSize: 12, padding: '4px 8px', fontFamily: 'inherit' }} />
  );
  const save = () => {
    const changed = brief.fields.filter((f) => (draft[f.key] ?? '').trim() !== f.value).map((f) => labelOf(f).toLowerCase());
    (tool === 'gimp' ? getSidecar().saveImageBrief(model.slug, draft) : getSidecar().saveModelBrief(model.slug, draft)).catch(() => {});
    setEditing(false);
    if (changed.length) sayToAva(`I've edited the brief for "${model.name}" — I changed ${changed.join(', ')}. Have a look at my version.`);
  };
  const agree = () => {
    pendingAgree.add(model.slug);
    (tool === 'gimp' ? getSidecar().agreeImageBrief(model.slug) : getSidecar().agreeModelBrief(model.slug)).catch(() => {});
  };

  return (
    <div style={card}>
      <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, borderBottom: `1px solid ${BORDER}`, padding: '10px 16px' }}>
        <p style={label}>{tt('dash.studio.model.brief', 'The brief')}</p>
        {modelBrief && brief.kind && (
          <span style={{ borderRadius: 999, border: `1px solid ${BORDER}`, padding: '2px 8px', fontSize: 10, fontWeight: 500, color: '#a6adc8' }}>
            {brief.kind === 'character' ? tt('dash.studio.model.kind_character', 'Character') : tt('dash.studio.model.kind_prop', 'Prop')}
          </span>
        )}
        <span style={{ marginLeft: 'auto', borderRadius: 999, padding: '2px 8px', fontSize: 10, fontWeight: 500,
          ...(agreed ? { background: 'rgba(52,211,153,0.12)', color: '#34d399' } : { background: 'rgba(240,162,75,0.14)', color: '#f0a24b' }) }}>
          {agreed ? tt('dash.studio.model.agreed', 'Agreed') : tt('dash.studio.model.proposed', 'Waiting for you')}
        </span>
      </div>
      <div style={{ minHeight: 0, flex: 1, overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {modelBrief && brief.standInFor && (
          <p style={{ margin: 0, borderRadius: 8, background: 'rgba(96,165,250,0.08)', padding: '6px 10px', fontSize: 11.5, color: '#a6adc8', lineHeight: 1.5 }}>
            {tt('dash.studio.model.stand_in_note', 'Unreal’s {who} is standing in until the character’s body is built. Its animations belong to the character, and come across to it later.').replace('{who}', brief.mannequin === 'manny' ? 'Manny' : 'Quinn')}
          </p>
        )}
        {theirs.map((picture) => (
          <div key={picture.key} style={{ borderRadius: 8, border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)', background: 'color-mix(in srgb, var(--accent) 5%, transparent)', padding: '8px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <p style={{ fontSize: 10.5, fontWeight: 500, color: '#a6adc8', margin: 0 }}>{labelOf(picture)}</p>
              <span style={{ marginLeft: 'auto', fontSize: 10, color: '#8b8398' }}>
                {picture.value ? tt('dash.studio.model.your_words', 'Your words') : tt('dash.studio.model.picture_missing', 'Not given yet')}
              </span>
            </div>
            {editing ? fieldInput(picture.key) : (
              <p style={{ fontSize: 12, color: '#cdd6f4', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
                {picture.value || tt('dash.studio.model.picture_missing_hint', 'Tell Ava what you want to see — in your own words.')}
              </p>
            )}
          </div>
        ))}
        {picture && <p style={{ ...label, marginTop: 4 }}>{tt('dash.studio.model.proposal', 'Ava\u2019s research and proposal')}</p>}
        {rest.map((f) => (
          <div key={f.key}>
            <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{labelOf(f)}</p>
            {editing ? fieldInput(f.key) : (
              <p style={{ fontSize: 12, color: '#cdd6f4', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{f.value || '—'}</p>
            )}
          </div>
        ))}
        {brief.reasoning && !editing && (
          <div style={{ marginTop: 4, borderRadius: 8, background: 'rgba(255,255,255,0.04)', padding: '8px 12px' }}>
            <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{tt('dash.studio.model.reasoning', 'Ava’s reasoning')}</p>
            <p style={{ fontSize: 12, color: '#a6adc8', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{brief.reasoning}</p>
          </div>
        )}
        {!editing && modelBrief && brief.kind === 'character' && <ClipBriefs model={model} />}
        {!editing && <FoundPictures model={model} room={tool === 'gimp' ? 'gimp' : 'blender'} />}
      </div>
      <div style={{ flexShrink: 0, borderTop: `1px solid ${BORDER}`, padding: '10px 16px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {editing ? (
          <>
            <button style={btn(true)} onClick={save}>{tt('dash.studio.model.save', 'Save changes')}</button>
            <button style={btn()} onClick={() => setEditing(false)}>{tt('dash.studio.model.cancel', 'Cancel')}</button>
          </>
        ) : (
          <>
            {!agreed && <button style={btn(true)} onClick={agree}>{tt('dash.studio.model.agree', 'Agree the brief')}</button>}
            <button style={btn()} onClick={() => setEditing(true)}>{tt('dash.studio.model.edit', 'Edit')}</button>
            <span style={{ fontSize: 10.5, color: '#8b8398' }}>
              {agreed
                ? tt('dash.studio.model.agreed_hint', 'Changing it means agreeing it again.')
                : brief.editedByPerson
                ? tt('dash.studio.model.edited_hint', 'You edited this — agree it when it’s right.')
                : tt('dash.studio.model.proposed_hint', 'Question it with Ava below, then agree.')}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
