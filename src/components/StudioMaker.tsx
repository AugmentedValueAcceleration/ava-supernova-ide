import { useEffect, useMemo, useRef, useState } from 'react';
import { Play, Stop } from '@phosphor-icons/react';
import {
  MAKER_NAME, MEDIA_MAKERS, pickMaker, searchVoices, studioVoices, voiceSampleUrl,
  type MakerChoices, type MediaKind, type MediaMaker, type StudioVoice,
} from '@ava/core/creative';
import { getSidecar, type SidecarEvent } from '../lib/sidecar';
import { t } from '../lib/i18n';
import { Select } from './Select';

/**
 * Who makes the pictures, clips and voiceovers: the choice, what it costs, and
 * the voices to listen to. The extension's copy is
 * dashboard-ui/src/components/StudioMaker.tsx: keep the two in step. The rules are core's (creative/studio-panel.ts).
 */

const CARD_BORDER = 'color-mix(in srgb, var(--accent) 20%, transparent)';

export type MakerKeys = Record<MediaMaker, boolean>;

/** The choices, kept in ~/.ava with the other app's. Read again when the window comes back, in case they changed there. */
export function useMakers(keys: MakerKeys) {
  const [choices, setChoices] = useState<MakerChoices>({});
  useEffect(() => {
    const sc = getSidecar();
    const onEvent = (e: SidecarEvent) => {
      if (e.event === 'studio_makers') setChoices((e as unknown as { choices?: MakerChoices }).choices ?? {});
    };
    const load = () => { sc.studioMakers().catch(() => {}); };
    sc.onAny(onEvent);
    window.addEventListener('focus', load);
    load();
    return () => { sc.offAny(onEvent); window.removeEventListener('focus', load); };
  }, []);
  const makerOf = (kind: MediaKind): MediaMaker => pickMaker(choices[kind], (m) => keys[m]) ?? 'qwen';
  const choose = (kind: MediaKind, maker: MediaMaker) => {
    setChoices((c) => ({ ...c, [kind]: maker }));
    getSidecar().studioMakers(kind, maker).catch(() => {});
  };
  return { makerOf, choose };
}

/** "Made with", and what one costs. */
export function MadeWith({ maker, keys, cost, onChoose }: { maker: MediaMaker; keys: MakerKeys; cost: string; onChoose: (maker: MediaMaker) => void }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
        <span>{t('dash.studio.made_with')}</span>
        <Select size="sm" style={{ width: 150 }} value={maker} onChange={(v) => onChoose(v as MediaMaker)}
          options={MEDIA_MAKERS.map((m) => ({
            value: m, label: MAKER_NAME[m], disabled: !keys[m],
            hint: keys[m] ? undefined : t('dash.studio.add_key', { maker: MAKER_NAME[m] }),
          }))} />
      </div>
      <p style={{ fontSize: 10.5, color: '#8b8398', margin: '4px 0 0', lineHeight: 1.5 }}>{cost} {t('dash.studio.cost.billed', { maker: MAKER_NAME[maker] })}</p>
    </div>
  );
}

/** Every voice this maker has for the language, each with a recording to hear first. */
export function VoicePicker({ maker, language, value, onChange }: { maker: MediaMaker; language: string; value: string; onChange: (id: string) => void }) {
  const [typed, setTyped] = useState('');
  const [playing, setPlaying] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const all = useMemo(() => studioVoices(maker, language), [maker, language]);
  const shown = useMemo(() => searchVoices(all, typed), [all, typed]);

  const stop = () => { audio.current?.pause(); audio.current = null; setPlaying(null); };
  // Another maker, another language or leaving the room: nothing keeps talking.
  useEffect(() => { setTyped(''); setFailed(false); return stop; }, [maker, language]);
  // The one picked is in view, whoever picked it.
  useEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>('[data-picked="true"]');
    if (!box || !row) return;
    const b = box.getBoundingClientRect(), r = row.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - 40;
  }, [value, maker, language]);

  const hear = (id: string) => {
    const same = playing === id;
    stop();
    setFailed(false);
    if (same) return;
    const a = new Audio(voiceSampleUrl(maker, id));
    audio.current = a;
    setPlaying(id);
    const over = (bad: boolean) => { if (audio.current !== a) return; audio.current = null; setPlaying(null); setFailed(bad); };
    a.onended = () => over(false);
    a.onerror = () => over(true);
    a.play().catch(() => over(true));
  };

  const row = (v: StudioVoice) => {
    const on = v.id === value;
    return (
      <div key={v.id} data-picked={on} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '6px 8px', borderRadius: 8, background: on ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : 'transparent' }}>
        <button type="button" onClick={() => hear(v.id)} aria-label={t(playing === v.id ? 'dash.studio.voice.stop_sample' : 'dash.studio.voice.hear', { voice: v.name })}
          title={t(playing === v.id ? 'dash.studio.voice.stop_sample' : 'dash.studio.voice.hear', { voice: v.name })}
          style={{ flexShrink: 0, width: 24, height: 24, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', background: 'transparent', padding: 0, border: `1px solid ${playing === v.id ? 'var(--accent)' : CARD_BORDER}`, color: playing === v.id ? 'var(--accent)' : '#a6adc8' }}>
          {playing === v.id ? <Stop size={10} weight="fill" /> : <Play size={10} weight="fill" />}
        </button>
        <button type="button" onClick={() => onChange(v.id)} aria-pressed={on} style={{ flex: 1, minWidth: 0, textAlign: 'left', background: 'transparent', border: 'none', padding: 0, cursor: 'pointer' }}>
          <span style={{ display: 'block', fontSize: 12, color: on ? 'var(--accent)' : '#cdd6f4' }}>{v.name}</span>
          {v.about && <span style={{ display: 'block', fontSize: 10.5, lineHeight: 1.4, color: '#8b8398' }}>{v.about}</span>}
        </button>
      </div>
    );
  };

  return (
    <div>
      <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t('dash.studio.voice.search')} aria-label={t('dash.studio.voice.search')}
        style={{ width: '100%', padding: '7px 12px', borderRadius: 8, fontSize: 12, outline: 'none', background: 'rgba(26,16,40,0.5)', color: '#cdd6f4', border: `1px solid ${CARD_BORDER}`, boxSizing: 'border-box' }} />
      <div ref={list} style={{ marginTop: 8, maxHeight: 300, overflowY: 'auto', borderRadius: 8, border: `1px solid ${CARD_BORDER}`, padding: 4 }}>
        {maker === 'qwen'
          ? (['neutral', 'accent', 'dialect'] as const).map((g) => {
            const rows = shown.filter((v) => v.group === g);
            return rows.length > 0 && (
              <div key={g}>
                <div style={{ padding: '8px 8px 4px', fontSize: 10, color: '#8b8398' }}>{t(`dash.studio.voice.group_${g}`)}</div>
                {rows.map(row)}
              </div>
            );
          })
          : shown.map(row)}
        {shown.length === 0 && <p style={{ fontSize: 11, color: '#8b8398', margin: 0, padding: 8 }}>{t('dash.studio.voice.no_match')}</p>}
      </div>
      {failed && <p role="status" style={{ fontSize: 10.5, color: '#8b8398', margin: '8px 0 0' }}>{t('dash.studio.voice.sample_failed')}</p>}
    </div>
  );
}
