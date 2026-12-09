import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { getSidecar, type SidecarEvent } from '../lib/sidecar';
import { tt, useLocale } from '../lib/i18n';
import { Select } from './Select';
import { NumberField } from './NumberField';

// ─── Model profiles (plan 2026-12-07-model-profiles) ─────────────────────────
//
// Named sets of per-model settings: a temperature and a max-tokens cap for
// each single model, and one setting per fleet. One is active, or none (each
// model's own defaults). The file lives in ~/.ava and is shared with the
// extension; core applies the active profile on every user-facing call, so
// what this screen shows is what is sent: models whose temperature is fixed,
// ignored or rejected by their provider say so and cannot be set.
//
// Identical in the extension (dashboard-ui/src/components/ModelProfiles.tsx).

interface Setting { temperature?: number; maxTokens?: number }
interface Profile { id: string; name: string; models: Record<string, Setting>; fleets: Record<string, Setting>; updatedAt: number }
interface ModelRow { key: string; name: string; provider: string; providerLabel: string; maxOutputTokens: number; thinking: boolean; temperature: { min: number; max: number } | { fixed: string } | null }
interface FleetRow { key: string; name: string; note: string }
interface Payload { activeId: string | null; profiles: Profile[]; models: ModelRow[]; fleets: FleetRow[]; thinkingFloor: number; error?: string }

type Inputs = Record<string, { t: string; m: string }>;

const fmt = (n: number) => n.toLocaleString('en-GB');

function toInputs(map: Record<string, Setting>): Inputs {
  const out: Inputs = {};
  for (const [k, v] of Object.entries(map)) out[k] = { t: v.temperature?.toString() ?? '', m: v.maxTokens?.toString() ?? '' };
  return out;
}

/** Blank = default. Returns a message when a value can't be used. */
function fromInputs(inputs: Inputs, rangeOf: (key: string) => { min: number; max: number } | null): { map: Record<string, Setting>; error: string | null } {
  const map: Record<string, Setting> = {};
  for (const [k, { t, m }] of Object.entries(inputs)) {
    const s: Setting = {};
    if (t.trim()) {
      const v = Number(t);
      const r = rangeOf(k);
      if (!r || !Number.isFinite(v)) return { map, error: tt('dash.profiles.bad_temp', 'A temperature is not a number.') };
      if (v < r.min || v > r.max) return { map, error: tt('dash.profiles.temp_range', 'A temperature is outside its model’s range ({min}–{max}).').replace('{min}', String(r.min)).replace('{max}', String(r.max)) };
      s.temperature = v;
    }
    if (m.trim()) {
      const v = Number(m);
      if (!Number.isInteger(v) || v < 1) return { map, error: tt('dash.profiles.bad_max', 'Max tokens must be a whole number.') };
      s.maxTokens = v;
    }
    if (s.temperature !== undefined || s.maxTokens !== undefined) map[k] = s;
  }
  return { map, error: null };
}

/**
 * The widest placeholder in each number column, measured in the boxes' own
 * font, plus each box's own chrome (border, chevrons, padding). A fixed column
 * cut "Default (0–2)" off, and longer in most languages ("За замовчуванням
 * (0–2)"), so the columns size to whatever the text is.
 */
function fitColumns(root: HTMLElement): [number, number] {
  const out: [number, number] = [0, 0];
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;left:-9999px;top:0';
  document.body.appendChild(probe);
  root.querySelectorAll<HTMLElement>('[data-profile-row]').forEach(row => {
    [1, 2].forEach((child, i) => {
      const box = row.children[child] as HTMLElement | undefined;
      const input = box?.querySelector('input');
      if (!box || !input || !input.placeholder) return;
      const cs = getComputedStyle(input);
      probe.style.fontFamily = cs.fontFamily;
      probe.style.fontSize = cs.fontSize;
      probe.style.fontWeight = cs.fontWeight;
      probe.style.letterSpacing = cs.letterSpacing;
      probe.textContent = input.placeholder;
      const chrome = box.getBoundingClientRect().width - input.clientWidth;
      const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      out[i] = Math.max(out[i], Math.ceil(probe.getBoundingClientRect().width + pad + chrome) + 2);
    });
  });
  probe.remove();
  return out;
}

const C = {
  text: '#cdd6f4', muted: '#6c7086', secondary: '#a6adc8', red: '#f38ba8',
  border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)',
};
const inputStyle: CSSProperties = {
  width: '100%', padding: '6px 8px', borderRadius: 6, boxSizing: 'border-box',
  border: '1px solid color-mix(in srgb, var(--accent) 18%, transparent)',
  background: 'rgba(10, 6, 18, 0.8)', color: C.text, fontSize: 12, fontFamily: 'monospace', outline: 'none',
};
const grid: CSSProperties = { display: 'grid', gap: 12, alignItems: 'start' };
const linkBtn = (color: string): CSSProperties => ({ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color, fontSize: 12 });
const ghostBtn: CSSProperties = { background: 'transparent', border: C.border, borderRadius: 8, padding: '7px 12px', color: C.secondary, fontSize: 12, cursor: 'pointer' };
const primaryBtn: CSSProperties = { background: 'var(--accent)', border: 'none', borderRadius: 8, padding: '7px 12px', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
const groupLabel: CSSProperties = { fontSize: 12, fontWeight: 600, color: C.secondary, marginTop: 16 };

export function ModelProfiles() {
  const locale = useLocale();
  const editorRef = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState<[number, number]>([0, 0]);
  const [data, setData] = useState<Payload | null>(null);
  const [editing, setEditing] = useState<{ id?: string; name: string; models: Inputs; fleets: Inputs } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // The editor closes on the reply to ITS save, never on a refresh that
  // arrives while editing (the extension changing the same file).
  const awaitingSave = useRef(false);

  useEffect(() => {
    const sc = getSidecar();
    const onEvent = (e: SidecarEvent) => {
      if (e.event !== 'model_profiles') return;
      const d = e as unknown as Payload;
      setData(d);
      if (awaitingSave.current) {
        awaitingSave.current = false;
        setProblem(d.error ?? null);
        if (!d.error) setEditing(null);
      } else if (d.error) {
        setProblem(d.error);
      }
    };
    sc.onAny(onEvent);
    sc.listModelProfiles().catch(() => {});
    return () => sc.offAny(onEvent);
  }, []);

  const groups = useMemo(() => {
    const out: Array<{ label: string; rows: ModelRow[] }> = [];
    for (const r of data?.models ?? []) {
      // Local models are not a vendor; their group name is a word, so it is translated.
      const label = r.provider === 'generic' ? tt('dash.chat.local', 'Local') : r.providerLabel;
      const g = out.find(x => x.label === label);
      if (g) g.rows.push(r); else out.push({ label, rows: [r] });
    }
    return out;
  }, [data, locale]);

  const isEditing = editing !== null;
  useLayoutEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const measure = () => {
      const next = fitColumns(root);
      setCols(prev => (prev[0] === next[0] && prev[1] === next[1] ? prev : next));
    };
    measure();
    document.fonts?.ready.then(measure).catch(() => {});
  }, [isEditing, data, locale]);
  const gridRow: CSSProperties = { ...grid, gridTemplateColumns: `minmax(0, 1fr) max(7rem, ${cols[0]}px) max(9rem, ${cols[1]}px)` };

  if (!data) return null;
  const sc = getSidecar();

  const startNew = () => { setProblem(null); setEditing({ name: '', models: {}, fleets: {} }); };
  const startEdit = (p: Profile) => { setProblem(null); setEditing({ id: p.id, name: p.name, models: toInputs(p.models), fleets: toInputs(p.fleets) }); };

  const save = () => {
    if (!editing) return;
    const modelRange = (k: string) => { const r = data.models.find(x => x.key === k)?.temperature; return r && 'min' in r ? r : null; };
    const models = fromInputs(editing.models, modelRange);
    const fleets = fromInputs(editing.fleets, () => ({ min: 0, max: 2 }));
    const error = models.error ?? fleets.error ?? (editing.name.trim() ? null : tt('dash.profiles.need_name', 'Give the profile a name.'));
    if (error) { setProblem(error); return; }
    awaitingSave.current = true;
    sc.saveModelProfile({ ...(editing.id ? { id: editing.id } : {}), name: editing.name.trim(), models: models.map, fleets: fleets.map }).catch(() => {});
  };

  // ── The editor ──────────────────────────────────────────────────────────
  if (editing) {
    const set = (which: 'models' | 'fleets', key: string, field: 't' | 'm', v: string) =>
      setEditing(e => e && ({ ...e, [which]: { ...e[which], [key]: { ...(e[which][key] ?? { t: '', m: '' }), [field]: v } } }));

    const row = (which: 'models' | 'fleets', key: string, name: string, temp: ModelRow['temperature'] | 'fleet', maxPlaceholder: string, note?: string) => {
      const v = editing[which][key] ?? { t: '', m: '' };
      const range = temp === 'fleet' ? { min: 0, max: 2 } : temp && 'min' in temp ? temp : null;
      const why = temp === 'fleet' ? null : temp && 'fixed' in temp ? tt(`dash.profiles.fixed.${key.split(':')[0]}`, temp.fixed) : temp === null ? tt('dash.profiles.temp_unknown', 'Not confirmed for this model yet, so it is never sent.') : null;
      return (
        <div key={key} data-profile-row style={{ ...gridRow, padding: '8px 0', borderTop: C.border }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
            {(note || why) && <div style={{ fontSize: 11, color: C.muted, marginTop: 2, lineHeight: 1.35 }}>{note ?? why}</div>}
          </div>
          <NumberField
            inputMode="decimal"
            step={0.1}
            min={range?.min ?? 0}
            max={range?.max}
            disabled={!range}
            value={range ? v.t : ''}
            placeholder={range ? `${tt('dash.profiles.default', 'Default')} (${range.min}–${range.max})` : '—'}
            title={why ?? undefined}
            onChange={next => set(which, key, 't', next)}
          />
          <NumberField
            step={1024}
            min={1}
            value={v.m}
            placeholder={maxPlaceholder}
            onChange={next => set(which, key, 'm', next)}
          />
        </div>
      );
    };

    return (
      <div ref={editorRef}>
        <input
          style={{ ...inputStyle, fontFamily: 'inherit', fontSize: 13, padding: '9px 12px', marginBottom: 14 }}
          placeholder={tt('dash.profiles.name_placeholder', 'Profile name, e.g. Precise coding')}
          value={editing.name}
          maxLength={60}
          onChange={e => setEditing({ ...editing, name: e.target.value })}
        />
        <div style={{ fontSize: 11, color: C.muted, marginBottom: 12, lineHeight: 1.45 }}>
          {tt('dash.profiles.editor_hint', 'Leave a box empty to keep that model’s own default. Max tokens is a cap: it can lower a model’s limit, never raise it, and a thinking model never goes under {floor}, because its thinking counts against the cap.').replace('{floor}', fmt(data.thinkingFloor))}
        </div>

        <div style={{ ...gridRow, fontSize: 10, fontWeight: 600, letterSpacing: 1.2, textTransform: 'uppercase', color: C.muted, paddingBottom: 4 }}>
          <span />
          <span>{tt('dash.profiles.temperature', 'Temperature')}</span>
          <span>{tt('dash.profiles.max_tokens', 'Max tokens')}</span>
        </div>

        <div style={{ ...groupLabel, marginTop: 8 }}>{tt('dash.profiles.fleets', 'Fleets')}</div>
        {data.fleets.map(f => row('fleets', f.key, f.name, 'fleet', tt('dash.profiles.each_max', 'Each model’s max'), tt(f.key.startsWith('fleet:') ? 'dash.profiles.fleet_note.custom' : `dash.profiles.fleet_note.${f.key}`, f.note)))}

        {groups.map(g => (
          <div key={g.label}>
            <div style={groupLabel}>{g.label}</div>
            {g.rows.map(r => row('models', r.key, r.name, r.temperature, `${tt('dash.profiles.max', 'Max')} ${fmt(r.maxOutputTokens)}`))}
          </div>
        ))}

        {problem && <div style={{ marginTop: 14, fontSize: 12, color: C.red }}>{problem}</div>}
        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button style={ghostBtn} onClick={() => { setEditing(null); setProblem(null); }}>{tt('dash.profiles.cancel', 'Cancel')}</button>
          <button style={primaryBtn} onClick={save}>{tt('dash.profiles.save', 'Save profile')}</button>
        </div>
      </div>
    );
  }

  // ── The picker ──────────────────────────────────────────────────────────
  const NONE = '__none__';
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{tt('dash.profiles.title', 'Model profile')}</div>
      <div style={{ fontSize: 11, color: C.muted, margin: '2px 0 12px' }}>
        {tt('dash.profiles.hint', 'Temperature and max response tokens, set per model and per fleet. With no profile, every model uses its own defaults.')}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: 1 }}>
          <Select
            value={data.activeId ?? NONE}
            onChange={v => { sc.activateModelProfile(v === NONE ? null : v).catch(() => {}); }}
            options={[{ value: NONE, label: tt('dash.profiles.none', 'None (model defaults)') }, ...data.profiles.map(p => ({ value: p.id, label: p.name }))]}
          />
        </div>
        <button style={ghostBtn} onClick={startNew}>{tt('dash.profiles.new', 'New profile')}</button>
      </div>
      {data.profiles.length > 0 && (
        <div style={{ marginTop: 12, border: C.border, borderRadius: 8 }}>
          {data.profiles.map((p, i) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px', borderTop: i ? C.border : 'none' }}>
              <span style={{ flex: 1, fontSize: 13, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.name}
                {p.id === data.activeId && (
                  <span style={{ marginLeft: 8, fontSize: 10, padding: '2px 6px', borderRadius: 4, color: 'var(--accent)', background: 'color-mix(in srgb, var(--accent) 18%, transparent)' }}>
                    {tt('dash.profiles.active', 'Active')}
                  </span>
                )}
              </span>
              {confirmDelete === p.id ? (
                <>
                  <span style={{ fontSize: 12, color: C.muted }}>{tt('dash.profiles.delete_q', 'Delete it?')}</span>
                  <button style={linkBtn(C.red)} onClick={() => { sc.deleteModelProfile(p.id).catch(() => {}); setConfirmDelete(null); }}>{tt('dash.profiles.delete_yes', 'Yes, delete')}</button>
                  <button style={linkBtn(C.muted)} onClick={() => setConfirmDelete(null)}>{tt('dash.profiles.cancel', 'Cancel')}</button>
                </>
              ) : (
                <>
                  <button style={linkBtn('var(--accent)')} onClick={() => startEdit(p)}>{tt('dash.profiles.edit', 'Edit')}</button>
                  <button style={linkBtn(C.muted)} onClick={() => setConfirmDelete(p.id)}>{tt('dash.profiles.delete', 'Delete')}</button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {problem && <div style={{ marginTop: 12, fontSize: 12, color: C.red }}>{problem}</div>}
    </div>
  );
}
