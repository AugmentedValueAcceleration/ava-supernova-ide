import { useEffect, useState, type CSSProperties } from 'react';
import { missingAppSteps, ROOM_APPS, type RoomApp } from '@ava/core/creative';
import { getSidecar, type SidecarEvent } from '../lib/sidecar';
import { tt } from '../lib/i18n';

const btn = (primary = false): CSSProperties => ({
  borderRadius: 8, padding: '6px 12px', fontSize: 12, fontWeight: 500, cursor: 'pointer',
  border: `1px solid ${primary ? 'color-mix(in srgb, var(--accent) 40%, transparent)' : 'rgba(255,255,255,0.12)'}`,
  background: primary ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
  color: primary ? 'var(--accent)' : '#a6adc8',
});

/** GIMP or Blender isn't on this computer: said as the room opens, with the way to get it. Nothing when it is. */
export function MissingApp({ tool, busy }: { tool: RoomApp; busy: boolean }) {
  const app = ROOM_APPS[tool];
  const [missing, setMissing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = () => { setChecking(true); const sc = getSidecar(); (tool === 'gimp' ? sc.gimpStatus() : sc.blenderStatus()).catch(() => setChecking(false)); };
  useEffect(() => {
    const sc = getSidecar();
    const handler = (ev: SidecarEvent) => {
      if (ev.event !== `${tool}_status`) return;
      const e = ev as unknown as { path: string | null; error?: string };
      setChecking(false); setMissing(!e.path); setError(e.error ?? null);
    };
    sc.onAny(handler);
    setMissing(false); check();
    return () => { sc.offAny(handler); };
  }, [tool]); // eslint-disable-line react-hooks/exhaustive-deps
  // Back from the installer: look again without being asked.
  useEffect(() => {
    if (!missing) return;
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [missing, tool]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!missing) return null;
  const say = (s: string) => s.replace(/\{app\}/g, app.name);
  // window.open does nothing inside Tauri, so links go through the opener.
  const get = async () => {
    try { const { openUrl } = await import('@tauri-apps/plugin-opener'); await openUrl(app.url); } catch { window.open(app.url, '_blank', 'noopener,noreferrer'); }
  };
  const choose = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({ multiple: false, directory: false, title: say(tt('dash.studio.missing.choose', 'I have it, choose where')), filters: navigator.userAgent.includes('Windows') ? [{ name: app.name, extensions: ['exe'] }] : undefined });
      if (typeof picked === 'string') await (tool === 'gimp' ? getSidecar().setGimpPath(picked) : getSidecar().setBlenderPath(picked));
    } catch { /* cancelled */ }
  };
  const small: CSSProperties = { fontSize: 12, color: '#a6adc8' };
  return (
    <div role="status" style={{ flexShrink: 0, marginBottom: 12, borderRadius: 12, border: '1px solid rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.1)', padding: '12px 16px' }}>
      <p style={{ margin: 0, fontSize: 13, fontWeight: 500, color: '#cdd6f4' }}>{say(tt('dash.studio.missing.title', '{app} isn’t on this computer yet'))}</p>
      <p style={{ ...small, margin: '2px 0 0' }}>{say(tt('dash.studio.missing.body', 'Ava makes everything in this room with {app}. It’s free, and takes a few minutes to install.'))}</p>
      <ol style={{ ...small, margin: '8px 0 0', paddingLeft: 20, lineHeight: 1.7 }}>
        {missingAppSteps(tool, navigator.userAgent).map(([key, text]) => <li key={key}>{say(tt(key, text))}</li>)}
      </ol>
      {error && <p style={{ ...small, margin: '8px 0 0', color: '#f38ba8' }}>{error}</p>}
      <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button style={btn(true)} onClick={() => { void get(); }}>{say(tt('dash.studio.missing.get', 'Get {app}'))}</button>
        <button style={{ ...btn(), opacity: checking ? 0.5 : 1 }} disabled={checking} onClick={check}>{checking ? tt('dash.studio.missing.checking', 'Looking…') : tt('dash.studio.missing.again', 'Check again')}</button>
        <button style={btn()} onClick={() => { void choose(); }}>{tt('dash.studio.missing.choose', 'I have it, choose where')}</button>
        <button style={{ ...btn(), opacity: busy ? 0.5 : 1 }} disabled={busy} onClick={() => window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text: say(tt('dash.studio.missing.ask', 'Please help me install {app}, one step at a time.')) } }))}>{tt('dash.studio.missing.help', 'Ask Ava to help')}</button>
      </div>
    </div>
  );
}
