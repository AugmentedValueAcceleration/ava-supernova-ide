// Your local model servers, in the IDE window (plan 2026-12-08-local-models, part 6).
//
// The sidecar owns the list (~/.ava/local-servers.json, shared with the
// extension and the CLI) and sends it as `local_servers` after every change.
// Each server's API key is in the shared OS keychain, which only this window
// can reach, so this module reads the keys and hands them to the sidecar.
// Mirrors the extension's src/local-servers.ts.

import { useEffect, useState } from 'react';
import { getSidecar, type SidecarEvent } from './sidecar';
import { keychainDelete, keychainGet, keychainSet, getLocalModelKey } from './keychain';

export type LocalServerView = NonNullable<SidecarEvent['servers']>[number];

const normalise = (url: string) => url.trim().replace(/\/+$/, '');

/** The keychain account of a server's key. Mirrors core localServerKeyAccount
 *  (this window cannot import core's Node code); the extension uses the same. */
export const localServerKeyAccount = (baseUrl: string) => `local.apiKey.${normalise(baseUrl).replace(/[^a-zA-Z0-9]+/g, '_')}`;

let latest: LocalServerView[] = [];
let sentKeys: string | null = null;
let started = false;
const listeners = new Set<(servers: LocalServerView[]) => void>();

/** Read every server's key and send them, when they differ from what the sidecar has. */
async function syncKeys(): Promise<void> {
  const keys: Record<string, string> = {};
  for (const [i, s] of latest.entries()) {
    const account = localServerKeyAccount(s.baseUrl);
    let key = await keychainGet(account).catch(() => null);
    // The one key from before part 6 belongs to the server that moved in first.
    if (!key && i === 0 && getLocalModelKey()) {
      key = getLocalModelKey();
      await keychainSet(account, key).catch(() => {});
    }
    if (key) keys[s.baseUrl] = key;
  }
  const json = JSON.stringify(keys);
  if (json === sentKeys) return;
  sentKeys = json;
  await getSidecar().sendLocalServerKeys(keys).catch(() => { sentKeys = null; });
}

/** Start following the list (once, at boot). */
export function startLocalServers(): void {
  if (started) return;
  started = true;
  const sidecar = getSidecar();
  sidecar.on('local_servers', (ev: SidecarEvent) => {
    latest = Array.isArray(ev.servers) ? ev.servers : [];
    for (const l of listeners) l(latest);
    void syncKeys();
  });
  // A (re)started sidecar knows no keys yet.
  sidecar.on('ready', () => { sentKeys = null; void sidecar.listLocalServers().catch(() => {}); });
  if (sidecar.isReady) void sidecar.listLocalServers().catch(() => {});
  // A key changed in the extension arrives when this window comes back into focus.
  window.addEventListener('focus', () => { void syncKeys(); });
}

/** The saved servers, kept current. */
export function useLocalServers(): LocalServerView[] {
  const [servers, setServers] = useState<LocalServerView[]>(latest);
  useEffect(() => {
    listeners.add(setServers);
    setServers(latest);
    return () => { listeners.delete(setServers); };
  }, []);
  return servers;
}

/** Save or clear one server's key, then hand the keys over again. */
export async function setLocalServerKey(baseUrl: string, key: string | null): Promise<void> {
  const account = localServerKeyAccount(baseUrl);
  if (key && key.trim()) await keychainSet(account, key.trim());
  else await keychainDelete(account);
  sentKeys = null;
  await syncKeys();
}
