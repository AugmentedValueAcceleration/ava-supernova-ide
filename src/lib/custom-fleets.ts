// Your own fleets, in the IDE window (plan 2026-12-09-custom-fleets).
//
// The sidecar owns ~/.ava/fleets.json (shared with the extension) and sends
// `fleets_state` after every change: the fleets, every model a seat could take,
// and the starting points. Settings → Models → Your fleets edits it, and the
// model pickers list the fleets from it, checked with the same rules
// (@ava/core/fleets) so a fleet that can't run can't be picked.
// Mirrors the extension's DashboardPanel postFleets.

import { useEffect, useState } from 'react';
import { checkFleet, fleetKind, findListedModel, type FleetsState } from '@ava/core/fleets';
import { getSidecar, type SidecarEvent } from './sidecar';

export interface FleetsStateEvent extends FleetsState {
  activeModel: string | null;
  createdId?: string;
  error?: string;
}

let latest: FleetsStateEvent | null = null;
let started = false;
const listeners = new Set<(s: FleetsStateEvent) => void>();

/** Start following the fleets (once, at boot). */
export function startCustomFleets(): void {
  if (started) return;
  started = true;
  const sidecar = getSidecar();
  sidecar.on('fleets_state', (ev: SidecarEvent) => {
    latest = ev as unknown as FleetsStateEvent;
    for (const l of listeners) l(latest);
  });
  // The list of models a seat can take changes with keys and local servers.
  const refresh = () => { void sidecar.listFleets().catch(() => {}); };
  sidecar.on('ready', refresh);
  sidecar.on('local_servers', refresh);
  // A key saved here reaches the sidecar first; ask a moment later.
  window.addEventListener('ava-byok-changed', () => setTimeout(refresh, 1500));
  if (sidecar.isReady) refresh();
}

/** The latest state, kept current; null until the sidecar has answered. */
export function useFleetsState(): FleetsStateEvent | null {
  const [state, setState] = useState<FleetsStateEvent | null>(latest);
  useEffect(() => {
    listeners.add(setState);
    setState(latest);
    return () => { listeners.delete(setState); };
  }, []);
  return state;
}

/** A fleet as a picker row: `fleet:<id>`, runnable or not, Cloud/Local/Mixed. */
export interface PickerFleet { id: string; name: string; available: boolean; kind: 'cloud' | 'local' | 'mixed'; supportsVision: boolean }

export function pickerFleets(state: FleetsStateEvent | null): PickerFleet[] {
  if (!state) return [];
  return state.fleets.map((f) => ({
    id: `fleet:${f.id}`,
    name: f.name,
    available: checkFleet(f, state.models).ok,
    kind: fleetKind(f),
    supportsVision: [f.seats.vision, f.seats.coordinator].some((k) => !!k && findListedModel(state.models, k)?.supportsVision === true),
  }));
}
