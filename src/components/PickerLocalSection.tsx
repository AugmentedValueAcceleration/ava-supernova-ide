// Your own fleets and the Local section, for every model picker in the IDE
// (plan 2026-12-09-custom-fleets): the main chat, the bottom panel and the
// rooms. One piece, so the three can't drift.
//
// Mirrors the extension's groupPickerModels (src/webview/fleet-copy.ts): your
// all-cloud fleets sit with ours; Local is always there, just below the fleets
// (his ask, 9 Dec), holding your fleets that use a local model and then your
// local models — or saying none were found, with the way to add one.

import { useMemo, type CSSProperties } from 'react';
import { tt, useLocale } from '../lib/i18n';
import { useLocalServers } from '../lib/local-servers';
import { useFleetsState, pickerFleets, type PickerFleet } from '../lib/custom-fleets';

/** A local model's name: the last part of its id (`org/model` → `model`). */
export const localModelName = (id: string): string => id.split('/').filter(Boolean).pop() || id;

/** Your local models as picker rows (`generic:<id>`), one per model across every server. */
export function useLocalPickerModels(): Array<{ id: string; name: string }> {
  const servers = useLocalServers();
  return useMemo(() => {
    const seen = new Set<string>();
    return servers
      .flatMap((s) => s.models.map((id) => ({ id: `generic:${id}`, name: s.label && s.models.length === 1 ? s.label : localModelName(id) })))
      .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [servers]);
}

/** Your fleets, split: all-cloud ones go with ours, the rest in Local. */
export function usePickerFleets(): { cloud: PickerFleet[]; local: PickerFleet[]; all: PickerFleet[] } {
  const state = useFleetsState();
  return useMemo(() => {
    const all = pickerFleets(state).sort((a, b) => (a.available === b.available ? a.name.localeCompare(b.name) : a.available ? -1 : 1));
    return { all, cloud: all.filter((f) => f.kind === 'cloud'), local: all.filter((f) => f.kind !== 'cloud') };
  }, [state]);
}

/** What the picker's button says for a fleet you built or a local model; null for anything else. */
export function customPickerLabel(model: string, fleets: PickerFleet[], local: Array<{ id: string; name: string }>): string | null {
  if (model.startsWith('fleet:')) return `✦ ${fleets.find((f) => f.id === model)?.name ?? tt('dash.fleets.default_name', 'My fleet')}`;
  if (model.startsWith('generic:')) {
    const row = local.find((m) => m.id === model);
    return `${tt('dash.chat.local', 'Local')} · ${row ? row.name : localModelName(model.slice('generic:'.length))}`;
  }
  return null;
}

const openSettings = () => { try { window.dispatchEvent(new CustomEvent('ava-navigate-dashboard', { detail: 'settings' })); } catch { /* no window */ } };

const rowStyle = (active: boolean, dim: boolean): CSSProperties => ({
  display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: '8px 10px',
  background: active && !dim ? 'color-mix(in srgb, var(--accent) 15%, transparent)' : 'transparent',
  border: 'none', borderRadius: 6, fontSize: 12, textAlign: 'left', cursor: 'pointer',
  color: dim ? '#6c7086' : active ? '#e0b0ff' : '#cdd6f4', opacity: dim ? 0.55 : 1,
});
const hover = (active: boolean, dim: boolean) => ({
  onMouseEnter: (e: React.MouseEvent<HTMLButtonElement>) => { if (!active && !dim) e.currentTarget.style.background = 'color-mix(in srgb, var(--accent) 8%, transparent)'; },
  onMouseLeave: (e: React.MouseEvent<HTMLButtonElement>) => { if (!active && !dim) e.currentTarget.style.background = 'transparent'; },
});
const dot = <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }} />;
export const pickerHeaderStyle: CSSProperties = { fontSize: 10, fontWeight: 600, color: '#6c7086', padding: '6px 10px 4px', textTransform: 'uppercase', letterSpacing: 0.8 };
const divider = <div style={{ height: 1, background: 'rgba(49, 34, 68, 0.5)', margin: '6px 0' }} />;

/** One of your fleets. Locked when something blocks it; a click then opens Settings, where the builder says what. */
export function FleetRow({ fleet, activeModel, onPick }: { fleet: PickerFleet; activeModel: string; onPick: (id: string) => void }) {
  useLocale();
  const active = activeModel === fleet.id;
  const locked = !fleet.available;
  return (
    <button type="button" title={fleet.name} onClick={() => (locked ? openSettings() : onPick(fleet.id))} style={rowStyle(active, locked)} {...hover(active, locked)}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{active && !locked && dot}✦ {fleet.name}</span>
      <span style={{ fontSize: 10, color: locked ? '#facc15' : 'var(--accent)' }}>
        {locked ? tt('model.fleet_fix', 'Fix in Settings') : tt(`model.fleet_kind.${fleet.kind}`, { cloud: 'Your fleet · Cloud', local: 'Your fleet · Local', mixed: 'Your fleet · Mixed' }[fleet.kind])}
      </span>
    </button>
  );
}

/** The Local section: always shown, with a divider above it. */
export function LocalSection({ fleets, models, activeModel, onPick }: {
  fleets: PickerFleet[];
  models: Array<{ id: string; name: string }>;
  activeModel: string;
  onPick: (id: string) => void;
}) {
  useLocale();
  return (
    <>
      {divider}
      <div style={pickerHeaderStyle}>{tt('dash.chat.local', 'Local')}</div>
      {fleets.length === 0 && models.length === 0 && (
        <button type="button" onClick={openSettings} style={{ ...rowStyle(false, false), color: '#6c7086' }}>
          <span>{tt('model.local_none', 'No local models found')}</span>
          <span style={{ fontSize: 10, color: 'var(--accent)' }}>{tt('model.local_add', 'Add one in Settings')}</span>
        </button>
      )}
      {fleets.map((f) => <FleetRow key={f.id} fleet={f} activeModel={activeModel} onPick={onPick} />)}
      {models.map((m) => {
        const active = activeModel === m.id;
        return (
          <button key={m.id} type="button" title={m.name} onClick={() => onPick(m.id)} style={rowStyle(active, false)} {...hover(active, false)}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{active && dot}<span style={{ fontWeight: active ? 600 : 400 }}>{m.name}</span></span>
          </button>
        );
      })}
    </>
  );
}
