import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { getSidecar } from '../lib/sidecar';
import { tt, useLocale } from '../lib/i18n';
import { Select } from './Select';
import { providerLabel } from '../lib/chat-models';
import { useFleetsState } from '../lib/custom-fleets';
import {
  FLEET_SEATS, FLEET_OVERRIDE_TASKS, SEAT_FOR_TASK, checkFleet, modelsForSeat, findListedModel, fleetKind, isLocalModelKey,
  type CustomFleet, type FleetSeat, type FleetProblem, type ListedModel, type FleetStart,
} from '@ava/core/fleets';

// ─── Settings → Models → Your fleets (plan 2026-12-09-custom-fleets, part 4) ─
//
// Build a fleet from any models you have: your keys, your local models, or
// both. Four seats, each doing one job; Advanced sends one task elsewhere.
// Seats are checked as you pick, with the same rules the sidecar uses
// (@ava/core/fleets), and the file is ~/.ava/fleets.json, shared with the
// extension.
//
// Identical in the extension (dashboard-ui/src/components/FleetsSettings.tsx).

/** What the screen edits: the fleet without its id-keeping dates. */
type Draft = Pick<CustomFleet, 'id' | 'name' | 'seats' | 'team' | 'goodFor' | 'overrides'>;

const toDraft = (f: CustomFleet): Draft => ({ id: f.id, name: f.name, goodFor: f.goodFor, seats: { ...f.seats }, overrides: { ...(f.overrides ?? {}) }, team: f.team });

const SEAT_HINT: Record<FleetSeat, string> = {
  coordinator: 'Runs the conversation, plans, checks security and teaches.',
  builder: 'Writes and changes code, and designs.',
  vision: 'Reads the pictures you attach.',
  quick: 'Chat, brainstorming and quick replies in the rooms.',
};
const SEAT_NAME: Record<FleetSeat, string> = { coordinator: 'Coordinator', builder: 'Builder', vision: 'Vision', quick: 'Quick' };
const TASK_NAME: Record<string, string> = {
  coding: 'Coding', vision: 'Pictures', image_gen: 'Image making', design: 'Design', planning: 'Planning',
  chat: 'Chat', brainstorm: 'Brainstorming', security: 'Security', teach: 'Teaching', long_context: 'Long documents',
};
const KIND_NAME = { cloud: 'Cloud', local: 'Local', mixed: 'Mixed' } as const;

const PROBLEM: Record<string, string> = {
  empty: 'Choose a model for the Coordinator: it runs the conversation.',
  not_found: '{model} isn’t available. For a local model, load it on your server.',
  no_key: 'Needs your {provider} key.',
  needs_tools: 'This model can’t use tools, so it can’t do this job.',
  needs_vision: 'This model can’t read pictures.',
  uses_coordinator: 'Empty: the Coordinator does this job.',
  no_vision: 'No model in this fleet can read pictures, so attached images won’t be read.',
  small_window: 'Its window is {window} tokens, under 64K: Ava runs lean on it, with fewer tools.',
  quick_no_tools: 'This model can’t use tools: the rooms can talk on it but not save.',
  local_swap: '{count} local models take turns on one graphics card, which can be slow.',
  local_missing: '{model} isn’t on your local server right now: load it there. Until then, another seat does this job.',
};

/** A retired model moved to its replacement (part 5): shown until the fleet is next saved. */
const retiredText = (r: { fromName: string; toName: string }) =>
  tt('dash.fleets.retired', '{from} was retired, so this fleet now uses {to}. Save the fleet to keep it.').replace('{from}', r.fromName).replace('{to}', r.toName);

function problemText(p: FleetProblem): string {
  let s = tt(`dash.fleets.check.${p.code}`, PROBLEM[p.code] ?? p.code);
  for (const [k, v] of Object.entries(p.params ?? {})) {
    const shown = k === 'provider' ? providerLabel(String(v)) : k === 'window' ? Number(v).toLocaleString() : String(v);
    s = s.replace(`{${k}}`, shown);
  }
  return s;
}

const keyOf = (m: ListedModel) => `${m.provider}:${m.id}`;
const modelLabel = (m: ListedModel) => `${m.provider === 'generic' ? tt('dash.chat.local', 'Local') : providerLabel(m.provider)} · ${m.name}`;

function costText(models: readonly ListedModel[], key: string | null | undefined): string | null {
  if (!key) return null;
  if (isLocalModelKey(key)) return tt('dash.fleets.cost_free', 'Free: runs on your computer');
  const p = findListedModel(models, key)?.pricing;
  if (!p) return tt('dash.fleets.cost_unknown', 'Price not listed');
  return tt('dash.fleets.cost', '${in} in · ${out} out, per million tokens')
    .replace('{in}', p.inputPerMillion.toFixed(2)).replace('{out}', p.outputPerMillion.toFixed(2));
}

/** A seat's or a task's options: models that can do the job, the ones you can't reach greyed with why. */
function options(models: readonly ListedModel[], pool: readonly ListedModel[], current: string | null | undefined, empty: string) {
  const shown = pool.filter((m) => !m.hiddenFromPicker || keyOf(m) === current);
  const sorted = [...shown].sort((a, b) =>
    (a.available === b.available ? 0 : a.available ? -1 : 1)
    || (a.provider === 'generic' ? -1 : b.provider === 'generic' ? 1 : 0)
    || modelLabel(a).localeCompare(modelLabel(b)));
  const out: Array<{ value: string; label: string; disabled?: boolean; hint?: string }> = [{ value: '', label: empty }];
  for (const m of sorted) {
    out.push({
      value: keyOf(m), label: modelLabel(m),
      ...(m.available ? {} : { disabled: true, hint: tt('dash.fleets.check.no_key', PROBLEM.no_key).replace('{provider}', providerLabel(m.provider)) }),
    });
  }
  // A saved model that is no longer listed still shows, so the seat isn't silently blank.
  if (current && !findListedModel(models, current)) out.push({ value: current, label: current, disabled: true, hint: problemText({ level: 'block', code: 'not_found', params: { model: current } }) });
  return out;
}

const C = {
  text: '#cdd6f4', muted: '#6c7086', secondary: '#a6adc8', red: '#f38ba8', yellow: '#f9e2af', green: '#a6e3a1',
  border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)',
};
const inputStyle: CSSProperties = {
  width: '100%', padding: '8px 12px', borderRadius: 8, boxSizing: 'border-box',
  border: '1px solid color-mix(in srgb, var(--accent) 18%, transparent)',
  background: 'rgba(10, 6, 18, 0.8)', color: C.text, fontSize: 13, outline: 'none',
};
const linkBtn = (color: string): CSSProperties => ({ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color, fontSize: 12 });
const ghostBtn: CSSProperties = { background: 'transparent', border: C.border, borderRadius: 8, padding: '7px 12px', color: C.secondary, fontSize: 12, cursor: 'pointer' };
const primaryBtn: CSSProperties = { background: 'var(--accent)', border: 'none', borderRadius: 8, padding: '7px 12px', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
const badge: CSSProperties = { fontSize: 10, padding: '2px 6px', borderRadius: 4, color: 'var(--accent)', background: 'color-mix(in srgb, var(--accent) 18%, transparent)' };
const small = (color: string): CSSProperties => ({ fontSize: 11, lineHeight: 1.4, color });

function Problems({ list }: { list: FleetProblem[] | undefined }) {
  if (!list?.length) return null;
  return (
    <div style={{ marginTop: 4 }}>
      {list.map((p, i) => <div key={i} style={small(p.level === 'block' ? C.red : C.yellow)}>{problemText(p)}</div>)}
    </div>
  );
}

export function FleetsSettings() {
  useLocale();
  const sc = getSidecar();
  const data = useFleetsState();
  const [editing, setEditing] = useState<Draft | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newFrom, setNewFrom] = useState<FleetStart>('suggest');
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // The editor opens on the reply to OUR create and closes on the reply to OUR
  // save, never on a refresh while editing (the extension changing the same file).
  const awaiting = useRef<'create' | 'save' | null>(null);

  useEffect(() => { sc.listFleets().catch(() => {}); }, []);
  useEffect(() => {
    if (!data) return;
    const was = awaiting.current;
    if (!was) { if (data.error) setProblem(data.error); return; }
    awaiting.current = null;
    setProblem(data.error ?? null);
    if (data.error) return;
    if (was === 'save') setEditing(null);
    if (was === 'create' && data.createdId) {
      const f = data.fleets.find((x) => x.id === data.createdId);
      if (f) { setEditing(toDraft(f)); setNewName(''); }
    }
  }, [data]);

  const check = useMemo(() => (editing && data ? checkFleet(editing, data.models) : null), [editing, data]);
  if (!data) return null;

  // ── The editor ──────────────────────────────────────────────────────────
  if (editing && check) {
    const kind = fleetKind(editing);
    const setSeat = (seat: FleetSeat, v: string) => setEditing({ ...editing, seats: { ...editing.seats, [seat]: v || null } });
    const setOverride = (task: string, v: string) => {
      const next = { ...(editing.overrides ?? {}) } as Record<string, string>;
      if (v) next[task] = v; else delete next[task];
      setEditing({ ...editing, overrides: next });
    };
    const visionKey = editing.seats.vision ?? (findListedModel(data.models, editing.seats.coordinator ?? '')?.supportsVision ? editing.seats.coordinator : null);
    const cloudReadsPictures = kind === 'mixed' && !!visionKey && !isLocalModelKey(visionKey);
    const save = () => {
      if (!editing.name.trim()) { setProblem(tt('dash.fleets.need_name', 'Give the fleet a name.')); return; }
      awaiting.current = 'save';
      sc.saveFleet({ ...editing, name: editing.name.trim() }).catch(() => {});
    };

    return (
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <input style={{ ...inputStyle, flex: 1 }} placeholder={tt('dash.fleets.name_placeholder', 'Fleet name, e.g. Local coder')}
            value={editing.name} maxLength={60} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          <span style={{ ...badge, fontSize: 11, padding: '4px 8px' }}>{tt(`dash.fleets.kind.${kind}`, KIND_NAME[kind])}</span>
        </div>
        {(data.retired[editing.id] ?? []).map((r, i) => <div key={i} style={{ ...small(C.yellow), marginBottom: 8 }}>{retiredText(r)}</div>)}
        <input style={{ ...inputStyle, fontSize: 12, marginBottom: 14 }} placeholder={tt('dash.fleets.good_for', 'What it’s good for (optional)')}
          value={editing.goodFor ?? ''} maxLength={120} onChange={(e) => setEditing({ ...editing, goodFor: e.target.value })} />

        {FLEET_SEATS.map((seat, i) => {
          const empty = seat === 'coordinator' ? tt('dash.fleets.choose', 'Choose a model')
            : seat === 'vision' ? tt('dash.fleets.vision_empty', 'Empty (the Coordinator reads pictures, if it can)')
            : tt('dash.fleets.seat_empty', 'Empty (the Coordinator does it)');
          const cost = costText(data.models, editing.seats[seat]);
          return (
            <div key={seat} style={{ padding: '12px 0', borderTop: i ? C.border : 'none' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 4 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{tt(`dash.fleets.seat.${seat}`, SEAT_NAME[seat])}</span>
                {cost && <span style={small(C.muted)}>{cost}</span>}
              </div>
              <div style={{ ...small(C.muted), marginBottom: 8 }}>{tt(`dash.fleets.seat_hint.${seat}`, SEAT_HINT[seat])}</div>
              <Select value={editing.seats[seat] ?? ''} onChange={(v) => setSeat(seat, v)}
                options={options(data.models, modelsForSeat(seat, data.models), editing.seats[seat], empty)} />
              <Problems list={check.seats[seat]} />
              {seat === 'vision' && cloudReadsPictures && (
                <div style={{ ...small(C.muted), marginTop: 4 }}>
                  {tt('dash.fleets.cloud_vision_note', 'Pictures you attach go to this cloud model to be read, even though the rest of the fleet runs on your computer.')}
                </div>
              )}
            </div>
          );
        })}

        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginTop: 8, padding: 12, border: C.border, borderRadius: 8, cursor: 'pointer' }}>
          <input type="checkbox" style={{ marginTop: 2, accentColor: 'var(--accent)' }} checked={editing.team} onChange={(e) => setEditing({ ...editing, team: e.target.checked })} />
          <span>
            <span style={{ display: 'block', fontSize: 13, color: C.text }}>{tt('dash.fleets.team', 'Specialist team')}</span>
            <span style={{ display: 'block', ...small(C.muted) }}>
              {tt('dash.fleets.team_hint', 'Planning, security, brainstorming and teaching get a team of specialists, each on this fleet’s seats.')}
              {kind !== 'cloud' && <> {tt('dash.fleets.team_local', 'Off to start with: on one graphics card the team takes turns, which is slow.')}</>}
            </span>
          </span>
        </label>

        <button style={{ ...linkBtn('var(--accent)'), marginTop: 14 }} onClick={() => setAdvancedOpen(!advancedOpen)}>
          {advancedOpen ? '▾' : '▸'} {tt('dash.fleets.advanced', 'Advanced: send a task to another model')}
        </button>
        {advancedOpen && (
          <div style={{ marginTop: 8 }}>
            {FLEET_OVERRIDE_TASKS.map((task, i) => {
              const seat = SEAT_FOR_TASK[task];
              const seatModel = findListedModel(data.models, editing.seats[seat] ?? '') ?? findListedModel(data.models, editing.seats.coordinator ?? '');
              const pool = data.models.filter((m) => (task === 'vision' ? m.supportsVision === true : task === 'coding' || task === 'design' ? m.supportsToolCalls !== false : true));
              const current = (editing.overrides as Record<string, string> | undefined)?.[task];
              return (
                <div key={task} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 9rem) minmax(0, 1fr)', gap: 12, alignItems: 'start', padding: '8px 0', borderTop: i ? C.border : 'none' }}>
                  <span style={{ fontSize: 12, color: C.text, paddingTop: 6 }}>{tt(`dash.fleets.task.${task}`, TASK_NAME[task])}</span>
                  <div>
                    <Select size="sm" value={current ?? ''} onChange={(v) => setOverride(task, v)}
                      options={options(data.models, pool, current, tt('dash.fleets.advanced_seat', 'Its seat ({model})').replace('{model}', seatModel?.name ?? '—'))} />
                    <Problems list={check.overrides[task]} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <Problems list={check.fleet} />
        {problem && <div style={{ marginTop: 14, fontSize: 12, color: C.red }}>{problem}</div>}
        {!check.ok && <div style={{ ...small(C.muted), marginTop: 14 }}>{tt('dash.fleets.blocked_hint', 'You can save it now and finish later: it shows in the model list once nothing above is red.')}</div>}
        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button style={ghostBtn} onClick={() => { setEditing(null); setProblem(null); }}>{tt('dash.profiles.cancel', 'Cancel')}</button>
          <button style={primaryBtn} onClick={save}>{tt('dash.fleets.save', 'Save fleet')}</button>
        </div>
      </div>
    );
  }

  // ── The list ────────────────────────────────────────────────────────────
  const startOptions = [
    { value: 'suggest', label: tt('dash.fleets.from.suggest', 'Ava’s suggestion, from what you have'),
      ...(data.suggestion ? {} : { disabled: true, hint: tt('dash.fleets.from.suggest_none', 'Add a key or a local model first.') }) },
    { value: 'auto', label: tt('dash.fleets.from.auto', 'Copy Maestro') },
    { value: 'supernova', label: tt('dash.fleets.from.supernova', 'Copy Supernova') },
    { value: 'aurora', label: tt('dash.fleets.from.aurora', 'Copy Aurora') },
    { value: 'empty', label: tt('dash.fleets.from.empty', 'Start empty') },
  ];
  const from: FleetStart = newFrom === 'suggest' && !data.suggestion ? 'empty' : newFrom;
  const create = () => {
    setProblem(null);
    awaiting.current = 'create';
    sc.createFleet(newName.trim() || tt('dash.fleets.default_name', 'My fleet'), from).catch(() => {});
  };
  // The chat's model, so "Use" picks a fleet the same way the pickers do.
  const use = (key: string) => {
    try { localStorage.setItem('ava-ide-chat-model', key); } catch { /* quota */ }
    sc.setModel(key).catch(() => {});
    try { window.dispatchEvent(new CustomEvent('ava-ide-model-changed')); } catch { /* no window */ }
  };

  return (
    <div>
      <div style={{ ...small(C.muted), fontSize: 12, marginBottom: 12 }}>
        {tt('dash.fleets.hint', 'Build a fleet from any models you have: your keys, your local models, or both. Each seat does one job.')}
      </div>
      {data.fleets.length > 0 && (
        <div style={{ marginBottom: 14, border: C.border, borderRadius: 8 }}>
          {data.fleets.map((f, i) => {
            const ok = checkFleet(f, data.models).ok;
            const kind = fleetKind(f);
            const inUse = data.activeModel === `fleet:${f.id}`;
            return (
              <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px', borderTop: i ? C.border : 'none' }}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 13, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>✦ {f.name}</span>
                  <span style={{ display: 'block', ...small(C.muted) }}>
                    {tt(`dash.fleets.kind.${kind}`, KIND_NAME[kind])}
                    {' · '}
                    <span style={{ color: ok ? C.green : C.yellow }}>{ok ? tt('dash.fleets.ready', 'Ready') : tt('dash.fleets.needs_fix', 'Needs a fix')}</span>
                    {f.goodFor ? ` · ${f.goodFor}` : ''}
                  </span>
                  {(data.retired[f.id] ?? []).map((r, i) => <span key={i} style={{ display: 'block', ...small(C.yellow) }}>{retiredText(r)}</span>)}
                </span>
                {confirmDelete === f.id ? (
                  <>
                    <span style={{ fontSize: 12, color: C.muted }}>{tt('dash.profiles.delete_q', 'Delete it?')}</span>
                    <button style={linkBtn(C.red)} onClick={() => { sc.deleteFleet(f.id).catch(() => {}); setConfirmDelete(null); }}>{tt('dash.profiles.delete_yes', 'Yes, delete')}</button>
                    <button style={linkBtn(C.muted)} onClick={() => setConfirmDelete(null)}>{tt('dash.profiles.cancel', 'Cancel')}</button>
                  </>
                ) : (
                  <>
                    {inUse
                      ? <span style={badge}>{tt('dash.fleets.in_use', 'In use')}</span>
                      : ok && <button style={linkBtn('var(--accent)')} onClick={() => use(`fleet:${f.id}`)}>{tt('dash.fleets.use', 'Use')}</button>}
                    <button style={linkBtn('var(--accent)')} onClick={() => { setProblem(null); setAdvancedOpen(false); setEditing(toDraft(f)); }}>{tt('dash.profiles.edit', 'Edit')}</button>
                    <button style={linkBtn(C.muted)} onClick={() => setConfirmDelete(f.id)}>{tt('dash.profiles.delete', 'Delete')}</button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <input style={{ ...inputStyle, flex: 1, minWidth: 160, width: 'auto' }} placeholder={tt('dash.fleets.new_name', 'New fleet name')}
          value={newName} maxLength={60} onChange={(e) => setNewName(e.target.value)} />
        <Select style={{ flex: 1, minWidth: 220 }} value={from} onChange={(v) => setNewFrom(v as FleetStart)} options={startOptions} />
        <button style={primaryBtn} onClick={create}>{tt('dash.fleets.create', 'Create')}</button>
      </div>
      {problem && <div style={{ marginTop: 12, fontSize: 12, color: C.red }}>{problem}</div>}
    </div>
  );
}
