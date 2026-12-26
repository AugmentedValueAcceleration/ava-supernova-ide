import { setStudioTalk, studioTalkOn } from '../lib/studio-talk';
import { useEffect, useMemo, useRef, useState, useCallback, type ReactNode, type CSSProperties } from 'react';
import { Paperclip as PhPaperclip } from '@phosphor-icons/react';
import { getSidecar, type SidecarEvent } from '../lib/sidecar';
import { peekStudioHandoff, takeStudioHandoff, STUDIO_HANDOFF_EVENT } from '../lib/studio-handoff';
import { ModelRoom, modelPanelSummary, type IdeModel } from './ModelRoom';
import { useLibraryFolders, folderContextLine } from './LibraryFolders';
import { useModeAvailability } from '../lib/mode-availability';
import {
  TTS_VOICE_SPEEDS, TTS_VOICE_VOLUMES, voiceSpeechRate, voiceVolume, type MediaMaker,
  PICTURE_SIZES, STARTING_VOICE, clipCost, clipLengths, clipResolutions, fitClipLength, mediaPanelLine, pictureCost, pictureSize, studioLanguages, studioVoice, voiceCost, voiceForLanguage,
} from '@ava/core/creative';
import { MadeWith, VoicePicker, useMakers } from './StudioMaker';
import { logDiag } from '../lib/sidecar-log';
import { RoomModelPicker } from './RoomModelPicker';
import { Select } from './Select';
import { BrandKitsPage, type KitActions } from './BrandKitsPage';
import { convertFileSrc } from '@tauri-apps/api/core';
import { activeKit, loadKits, upsertKit, connectKitStore, applyStoreKits, storeKits, type BrandKit, type KitShapes, type PieceDef } from '../lib/asset-forge/brand-kit';
import { withBrandDirection } from '../lib/asset-forge/generate';
import { useCreativeGallery } from '../lib/creative-gallery';
import { t, tt } from '../lib/i18n';
import { STUDIO_FAILURE_TEXT, studioFailure, type StudioFailure } from '@ava/core/creative';

/**
 * Creative Studio (IDE) — the same as the extension's dashboard-ui/pages/DesignStudio.tsx
 * (Tailwind → inline styles). Pictures, clips and voices on the Open Canvas (the
 * user's own Qwen or MiniMax key), and the GIMP and Blender rooms (ModelRoom),
 * which make real files on their own computer. Icons and logos are made in the
 * GIMP room: their own tabs went on 26 Dec 2026.
 *
 * Ava's design_* tools reach the canvas through the sidecar's designControl → a
 * `design_tool` event we handle here; generation runs host-side (sidecar).
 *
 * The bottom Design Architect DOCK is a self-contained chat wired to the sidecar
 * on the 'design' surface (mirrors HealthRoomChat, lane === 'design').
 */

// Collapsed height of the chat dock (handle + static composer). The dock is
// bottom-anchored and animates its height COLLAPSED ⇄ 58% so the composer stays
// pinned at the bottom while the conversation slides above it.
const DOCK_COLLAPSED = 112;

const BORDER = 'var(--border, #2a2440)';
const CARD_BORDER = 'color-mix(in srgb, var(--accent) 20%, transparent)';

function clamp(n: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, n)); }

// Collapsible inspector group — clickable uppercase header + chevron.
function Section({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button onClick={() => setOpen(o => !o)}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', marginBottom: open ? 9 : 0 }}>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left', fontSize: 10.5, letterSpacing: 1.2, textTransform: 'uppercase', fontWeight: 500, color: '#8b8398' }}>{title}</span>
        <span style={{ flexShrink: 0, marginLeft: 8, fontSize: 8, color: '#8b8398', lineHeight: 1, transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s' }}>▼</span>
      </button>
      {open && children}
    </div>
  );
}

// mm:ss for the player time readouts.
function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// A bespoke horizontal drag bar — pointer capture, like a hue
// slider (onPointerDown → setPointerCapture, onPointerMove while buttons held,
// fraction derived from the track's bounding rect). Accent-filled progress + a
// draggable circular thumb. Used for the video scrubber and the volume control.
function DragBar({ value, onChange, height = 6, thumb = 13, dimTrack = 'rgba(26,16,40,0.85)', accent = 'var(--accent)', title }:
  { value: number; onChange: (v: number) => void; height?: number; thumb?: number; dimTrack?: string; accent?: string; title?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const seek = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect(); if (!r) return;
    onChange(clamp((clientX - r.left) / r.width, 0, 1));
  };
  const pct = clamp(value, 0, 1) * 100;
  return (
    <div ref={ref} title={title}
      onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); seek(e.clientX); }}
      onPointerMove={e => { if (e.buttons) seek(e.clientX); }}
      style={{ position: 'relative', width: '100%', height, borderRadius: 999, cursor: 'pointer', background: dimTrack, border: `1px solid ${CARD_BORDER}`, userSelect: 'none', touchAction: 'none' }}>
      <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${pct}%`, borderRadius: 999, background: accent, pointerEvents: 'none' }} />
      <div style={{ position: 'absolute', top: '50%', left: `${pct}%`, width: thumb, height: thumb, borderRadius: '50%', background: '#fff', border: `2px solid ${accent}`, boxShadow: '0 1px 4px rgba(0,0,0,0.5)', transform: 'translate(-50%,-50%)', pointerEvents: 'none' }} />
    </div>
  );
}

// A small round transport button (play/pause and friends), accent-tinted.
function TransportButton({ onClick, title, accent = false, children }:
  { onClick: () => void; title: string; accent?: boolean; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={title} aria-label={title}
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 38, height: 38, borderRadius: '50%', cursor: 'pointer', flexShrink: 0,
        border: `1px solid ${accent ? 'var(--accent)' : CARD_BORDER}`,
        background: accent ? 'var(--accent)' : 'rgba(26,16,40,0.6)',
        color: accent ? '#0d0916' : '#cdd6f4' }}>
      {children}
    </button>
  );
}

const iconBtnStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 30, height: 30, borderRadius: 8, cursor: 'pointer', flexShrink: 0, border: `1px solid ${CARD_BORDER}`, background: 'rgba(26,16,40,0.6)', color: '#a6adc8' };

// ── Bespoke Video player ────────────────────────────────────────────────────
// Dark stage + hand-built transport (NO <video controls>). A hidden <video ref>
// is wired so the controls "just work" the day a real src is set; with no src we
// drive a fake playhead over the chosen placeholder duration so the design is
// fully feelable. Scrubber = DragBar.
function VideoStage({ durationSec, src, generating }: { durationSec: number; src?: string; generating?: boolean }) {
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0); // 0..1
  const [volume, setVolume] = useState(0.8);
  const [muted, setMuted] = useState(false);
  const [isMax, setIsMax] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number>(0);
  const lastRef = useRef<number>(0);

  const hasSrc = () => !!videoRef.current?.currentSrc;

  // A fresh clip arrived → rewind the transport so it plays the new one from 0.
  useEffect(() => { setPlaying(false); setProgress(0); }, [src]);

  // Fake playhead — advance progress over durationSec while playing and no real
  // clip is loaded. A real <video> drives progress via onTimeUpdate instead.
  useEffect(() => {
    if (!playing || hasSrc()) return;
    lastRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastRef.current) / 1000; lastRef.current = now;
      setProgress(p => {
        const next = p + dt / Math.max(0.1, durationSec);
        if (next >= 1) { setPlaying(false); return 1; }
        return next;
      });
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing, durationSec]);

  // Keep the (optional) real element in sync with our controls.
  useEffect(() => { if (videoRef.current) videoRef.current.volume = muted ? 0 : volume; }, [volume, muted]);

  const toggle = () => {
    const v = videoRef.current;
    setPlaying(prev => {
      const next = !prev;
      if (next && progress >= 1) setProgress(0);
      if (v && hasSrc()) { if (next) void v.play().catch(() => {}); else v.pause(); }
      return next;
    });
  };
  const seek = (frac: number) => {
    setProgress(frac);
    const v = videoRef.current;
    if (v && hasSrc() && Number.isFinite(v.duration)) v.currentTime = frac * v.duration;
  };
  const onTimeUpdate = () => {
    const v = videoRef.current;
    if (v && hasSrc() && Number.isFinite(v.duration) && v.duration > 0) setProgress(v.currentTime / v.duration);
  };
  // "Fullscreen" = maximise within the panel (fixed overlay), consistent with the
  // extension where the real Fullscreen API is blocked in the sandboxed webview.
  const toggleMax = () => setIsMax(m => !m);
  useEffect(() => {
    if (!isMax) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setIsMax(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isMax]);

  const cur = progress * durationSec;

  return (
    <div style={isMax
      ? { position: 'fixed', inset: 0, zIndex: 2147483000, background: '#000', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }
      : { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Stage — clean dark (not the transparency checker; video isn't transparent) */}
      <div ref={stageRef} style={{ flex: 1, minHeight: 220, borderRadius: 12, border: `1px solid ${CARD_BORDER}`, position: 'relative', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'radial-gradient(120% 120% at 50% 30%, #171021, #0c0814)' }}>
        <video ref={videoRef} src={src || undefined} onTimeUpdate={onTimeUpdate} onEnded={() => setPlaying(false)} playsInline
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', background: 'transparent' }} />
        {!src && (
          <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center', padding: '0 32px', pointerEvents: 'none' }}>
            <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="5" width="15" height="14" rx="2" /><path d="m17 9 5-3v12l-5-3" />
            </svg>
            <div style={{ fontSize: 13.5, color: '#a6adc8' }}>{t('dash.studio.video.empty')}</div>
            <div style={{ fontSize: 12, color: '#8b8398', maxWidth: 320, lineHeight: 1.6 }}>{t('dash.studio.video.empty_hint')}</div>
          </div>
        )}
        {generating && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, background: 'rgba(12,8,20,0.74)', backdropFilter: 'blur(2px)' }}>
            <div style={{ width: 26, height: 26, borderRadius: '50%', border: `2px solid ${CARD_BORDER}`, borderTopColor: 'var(--accent)', animation: 'avaSpin 0.8s linear infinite' }} />
            <div style={{ fontSize: 12.5, color: '#a6adc8' }}>Generating your video… this can take a minute or two.</div>
            <style>{'@keyframes avaSpin { to { transform: rotate(360deg) } }'}</style>
          </div>
        )}
      </div>

      {/* Transport chrome — bespoke, always visible so the design is feelable */}
      <div style={{ borderRadius: 12, border: `1px solid ${CARD_BORDER}`, background: 'rgba(20,13,32,0.7)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <TransportButton onClick={toggle} title={playing ? 'Pause' : 'Play'} accent>
            {playing
              ? <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              : <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>}
          </TransportButton>
          <div style={{ flex: 1, minWidth: 0 }}>
            <DragBar value={progress} onChange={seek} title={t('dash.studio.transport.scrub')} />
          </div>
          <span style={{ fontSize: 11, fontFamily: 'monospace', color: '#a6adc8', whiteSpace: 'nowrap' }}>{fmtTime(cur)} / {fmtTime(durationSec)}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" onClick={() => setMuted(m => !m)} title={muted ? t('dash.studio.transport.unmute') : t('dash.studio.transport.mute')} aria-label={muted ? t('dash.studio.transport.unmute') : t('dash.studio.transport.mute')} style={iconBtnStyle}>
            {muted || volume === 0
              ? <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z" /><line x1="22" y1="9" x2="16" y2="15" /><line x1="16" y1="9" x2="22" y2="15" /></svg>
              : <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></svg>}
          </button>
          <div style={{ width: 96 }}>
            <DragBar value={muted ? 0 : volume} onChange={v => { setVolume(v); setMuted(false); }} height={5} thumb={11} title={t('dash.studio.transport.volume')} />
          </div>
          <div style={{ flex: 1 }} />
          <button type="button" onClick={toggleMax} title={isMax ? 'Restore (Esc)' : 'Maximise'} aria-label={isMax ? 'Restore' : 'Maximise'} style={iconBtnStyle}>
            {isMax
              ? <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3" /><path d="M21 8h-3a2 2 0 0 1-2-2V3" /><path d="M3 16h3a2 2 0 0 1 2 2v3" /><path d="M16 21v-3a2 2 0 0 1 2-2h3" /></svg>
              : <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3" /><path d="M21 8V5a2 2 0 0 0-2-2h-3" /><path d="M3 16v3a2 2 0 0 0 2 2h3" /><path d="M16 21h3a2 2 0 0 0 2-2v-3" /></svg>}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Bespoke Waveform (voice) player ─────────────────────────────────────────
// The signature element: a custom-drawn waveform on a devicePixelRatio-aware
// <canvas>. Bars are a DETERMINISTIC function of index (no Math.random → stable
// render). The waveform IS the scrubber: pointer down/move on it seeks (same
// setPointerCapture technique as DragBar). Played bars bright accent,
// unplayed dimmed. No <audio controls> — a fake playhead sweeps on play.
function deterministicAmp(i: number): number {
  // Layered sines over the bar index → an organic-but-stable envelope in 0..1.
  const a = Math.sin(i * 0.45) * 0.5 + 0.5;
  const b = Math.sin(i * 0.13 + 1.7) * 0.5 + 0.5;
  const c = Math.sin(i * 0.9 + 0.3) * 0.25 + 0.25;
  return clamp(0.12 + (a * 0.55 + b * 0.3 + c * 0.15) * 0.88, 0.06, 1);
}

function WaveformPlayer({ voiceName, durationSec }: { voiceName: string; durationSec: number }) {
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number>(0);
  const lastRef = useRef<number>(0);
  const progressRef = useRef(0);
  useEffect(() => { progressRef.current = progress; }, [progress]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current; if (!canvas) return;
    const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
    if (cssW === 0 || cssH === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    let accent = getComputedStyle(canvas).getPropertyValue('--accent').trim();
    if (!accent) accent = '#c9a2ff';
    const barW = 3, gap = 2, step = barW + gap;
    const count = Math.max(1, Math.floor(cssW / step));
    const mid = cssH / 2;
    const p = progressRef.current;
    for (let i = 0; i < count; i++) {
      const amp = deterministicAmp(i);
      const h = Math.max(2, amp * (cssH * 0.86));
      const x = i * step;
      const played = (i + 0.5) / count <= p;
      ctx.globalAlpha = played ? 1 : 0.26;
      ctx.fillStyle = accent;
      const y = mid - h / 2;
      const r = Math.min(1.5, barW / 2);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + barW, y, x + barW, y + h, r);
      ctx.arcTo(x + barW, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + barW, y, r);
      ctx.closePath();
      ctx.fill();
    }
    // Playhead line.
    ctx.globalAlpha = 1;
    const px = clamp(p, 0, 1) * cssW;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(px - 0.75, 0, 1.5, cssH);
  }, []);

  // Redraw on progress change.
  useEffect(() => { draw(); }, [progress, draw]);
  // Redraw on resize (ResizeObserver) + once on mount.
  useEffect(() => {
    draw();
    const el = wrapRef.current; if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(el);
    return () => ro.disconnect();
  }, [draw]);

  // Fake playhead sweep on play.
  useEffect(() => {
    if (!playing) return;
    lastRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastRef.current) / 1000; lastRef.current = now;
      setProgress(pr => {
        const next = pr + dt / Math.max(0.1, durationSec);
        if (next >= 1) { setPlaying(false); return 1; }
        return next;
      });
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing, durationSec]);

  const toggle = () => setPlaying(prev => { const next = !prev; if (next && progressRef.current >= 1) setProgress(0); return next; });
  const seek = (clientX: number) => {
    const r = canvasRef.current?.getBoundingClientRect(); if (!r) return;
    setProgress(clamp((clientX - r.left) / r.width, 0, 1));
  };

  const cur = progress * durationSec;

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 14, justifyContent: 'center' }}>
      <div style={{ borderRadius: 14, border: `1px solid ${CARD_BORDER}`, background: 'radial-gradient(120% 140% at 50% 0%, #171021, #0c0814)', padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* Waveform = scrubber */}
        <div ref={wrapRef} style={{ position: 'relative', width: '100%', height: 120 }}>
          <canvas ref={canvasRef}
            onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); seek(e.clientX); }}
            onPointerMove={e => { if (e.buttons) seek(e.clientX); }}
            style={{ width: '100%', height: '100%', display: 'block', cursor: 'pointer', touchAction: 'none' }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <TransportButton onClick={toggle} title={playing ? 'Pause' : 'Play'} accent>
            {playing
              ? <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              : <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>}
          </TransportButton>
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span style={{ fontSize: 13, color: '#cdd6f4', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{voiceName}</span>
            <span style={{ fontSize: 11, color: '#8b8398' }}>{t('dash.studio.voice.preview')}</span>
          </div>
          <div style={{ flex: 1 }} />
          <span style={{ fontSize: 11, fontFamily: 'monospace', color: '#a6adc8', whiteSpace: 'nowrap' }}>{fmtTime(cur)} / {fmtTime(durationSec)}</span>
        </div>
      </div>
      <div style={{ textAlign: 'center', fontSize: 12, color: '#8b8398' }}>{t('dash.studio.voice.empty')}</div>
    </div>
  );
}

type ViewId = 'model' | 'gimp' | 'image' | 'video' | 'voice' | 'brandkit';
// The groups (his call, 3 Nov 2026), the same as the extension's
// (dashboard-ui/src/lib/design-types.ts): Open Canvas · 2D · 3D
// (Brand & Web went with the Icon and Logo tabs, 26 Dec 2026: GIMP makes both).
// No "Game Dev" — a 3D model is as much for a product shot or a print as for a
// game. ONLY rooms that work are listed — no SOON placeholders — and a group
// with no working room is not shown, so 2D appears with its first room.
// Keys, not text: module-level, so labels resolve at render via t()/tt().
const GROUPS: { labelKey: string; label: string; accent: string; items: { id: ViewId; soon?: boolean }[] }[] = ([
  { labelKey: 'dash.studio.group.open_canvas', label: 'Open Canvas', accent: '#6aa9ff', items: [
    { id: 'video' },
    { id: 'voice' },
    { id: 'image' },
  ] },
  { labelKey: 'dash.studio.group.2d', label: '2D', accent: '#f0a24b', items: [
    { id: 'gimp' },
  ] },
  { labelKey: 'dash.studio.group.3d', label: '3D', accent: '#f0a24b', items: [
    { id: 'model' },
  ] },
] as { labelKey: string; label: string; accent: string; items: { id: ViewId; soon?: boolean }[] }[]).filter((g) => g.items.length > 0);

/** The lanes that generate on the user's Qwen or MiniMax key. With neither they
 *  are greyed out. GIMP, Blender and Brand Kit need no key. Mirrors the
 *  extension's KEY_VIEWS (dashboard-ui/src/lib/design-types.ts). */
const KEY_VIEWS: readonly ViewId[] = ['video', 'voice', 'image'];

export function DesignStudio() {
  const { qwen, minimax } = useModeAvailability().state.byok;
  const makerKeys = useMemo(() => ({ qwen, minimax }), [qwen, minimax]);
  // Reactive active kit — re-read whenever the brand kit changes anywhere (the
  // Brand Kit view, Ava's brand_kit tool) so the studio follows it instead of
  // freezing on the kit that happened to be active at mount.
  const [kitTick, setKitTick] = useState(0);
  const kit = useMemo(() => activeKit(), [kitTick]);
  useEffect(() => {
    const h = () => setKitTick(t => t + 1);
    window.addEventListener('ava-kit-changed', h);
    return () => window.removeEventListener('ava-kit-changed', h);
  }, []);
  // The shared store: ~/.ava/brand-kits.json, the same kits as the extension.
  useEffect(() => {
    const sc = getSidecar();
    const onKits = (e: SidecarEvent) => {
      if (e.event !== 'brand_kits') return;
      const data = e as unknown as { kits: BrandKit[]; activeId: string | null; project: { key: string; path: string } | null } & KitShapes;
      applyStoreKits(data.kits, data.activeId, data.project, { kinds: data.kinds, pieces: data.pieces, corePieces: data.corePieces, projects: data.projects });
    };
    sc.onAny(onKits);
    connectKitStore(
      (kits, activeId) => { sc.connectBrandKits(kits, activeId).catch(() => {}); },
      (change) => {
        (change.op === 'save' ? sc.saveBrandKit(change.kit) : change.op === 'delete' ? sc.deleteBrandKit(change.id) : sc.setActiveBrandKit(change.id)).catch(() => {});
      },
    );
    return () => { sc.offAny(onKits); };
  }, []);
  // Always the same place on entry: Video, on the Open Canvas. Every room is one
  // click away, so a fixed start beats trying to remember the last one.
  const [view, setView] = useState<ViewId>(() => {
    try {
      // "Open the kit" from the Brainstorm room lands on Brand Kits, once.
      const asked = sessionStorage.getItem('ava-design-open-view');
      if (asked) { sessionStorage.removeItem('ava-design-open-view'); return asked as ViewId; }
      // A hand-off from the main chat or a lesson names its room.
      const handed = peekStudioHandoff()?.view;
      if (handed) return handed as ViewId;
      return sessionStorage.getItem('ava-open-work') ? 'gimp' : 'video';
    } catch { return 'video'; }
  });
  // Without a Qwen or MiniMax key the image, video and voice lanes can't make
  // anything, so the Studio opens on GIMP instead, which needs neither.
  const hasMakerKey = qwen || minimax;
  const needsKey = (id: ViewId) => !hasMakerKey && KEY_VIEWS.includes(id);
  const { makerOf, choose: chooseMaker } = useMakers(makerKeys);
  useEffect(() => { if (needsKey(view)) setView('gimp'); }, [hasMakerKey, view]);  // eslint-disable-line react-hooks/exhaustive-deps
  // Which room the Design Architect chat reflects: greeting, chips, heading and persona.
  const designRoom = view;
  // The model on the 3D room's stage — its brief goes to Ava with every turn.
  const [activeModel, setActiveModel] = useState<IdeModel | null>(null);
  // Library folders: when the piece on the stage is in one, Ava is told so (Phase 3).
  const { folders: libraryFolders, plans: libraryPlans } = useLibraryFolders();
  const [roomWork, setRoomWork] = useState<string[]>([]);

  // ── Image lane (free-form Qwen-Image via sidecar — no armature, no matte) ──
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [imageGenerating, setImageGenerating] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageSize, setImageSize] = useState<string>(PICTURE_SIZES[0]);
  const imageResolverRef = useRef<((r: { ok: boolean; dataUrl?: string; error?: string; model?: string }) => void) | null>(null);
  const pendingImageRef = useRef(false);
  const lastImageTitleRef = useRef('Image');

  // ── Video lane (Wan 2.5 via sidecar: submit → poll → clip) ──
  // 2-30s. The old '5 | 10' was wan2.5's ceiling, which outlived the model by
  // two generations because it had been written down in several places.
  const [videoDuration, setVideoDuration] = useState('5');
  const [videoAspect, setVideoAspect] = useState('16:9');
  const [videoResolution, setVideoResolution] = useState('1080p');
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoGenerating, setVideoGenerating] = useState(false);

  // ── Voice lane (Qwen3-TTS via sidecar) ──
  // One picked voice for each maker, so switching back finds the old one still picked.
  const [voicePicks, setVoicePicks] = useState<Record<MediaMaker, string>>(STARTING_VOICE);
  const voiceMaker = makerOf('voice');
  const voiceName = voicePicks[voiceMaker];
  const setVoiceName = (id: string) => setVoicePicks((p) => ({ ...p, [voiceMaker]: id }));
  const [voiceScript, setVoiceScript] = useState('');
  // The API takes language_type and Ava can translate a read into any of
  // Qwen's ten languages. The extension had this control; the IDE did not.
  const [voiceLanguage, setVoiceLanguage] = useState('English');
  // 'normal' omits the parameter entirely rather than sending a neutral
  // number, so the voice keeps its own pace and its own default loudness.
  // (The default volume measures 75, not 50 — sending a plausible 50 would
  // have quietened every read while looking like it changed nothing.)
  const [voiceSpeed, setVoiceSpeed] = useState('normal');
  const [voiceLoudness, setVoiceLoudness] = useState('normal');
  const [voiceSrc, setVoiceSrc] = useState<string | null>(null);
  const [voiceGenerating, setVoiceGenerating] = useState(false);

  // The maker can change here or in the other app: the panel only ever shows what the one picked can do.
  const videoMaker = makerOf('video');
  useEffect(() => { setVideoDuration((s) => String(fitClipLength(videoMaker, Number(s)))); }, [videoMaker]);
  useEffect(() => {
    const language = studioLanguages(voiceMaker).includes(voiceLanguage) ? voiceLanguage : 'English';
    setVoiceLanguage(language);
    setVoicePicks((p) => ({ ...p, [voiceMaker]: voiceForLanguage(voiceMaker, p[voiceMaker], language) }));
  }, [voiceMaker]);  // eslint-disable-line react-hooks/exhaustive-deps
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceResolverRef = useRef<((r: { ok: boolean; url?: string; error?: string }) => void) | null>(null);

  const [dockOpen, setDockOpen] = useState(false);
  const [openKit, setOpenKit] = useState<BrandKit | null>(null);
  // A kit piece was just opened: its room starts on a clean stage.
  const [pieceStart, setPieceStart] = useState(false);
  useEffect(() => { if (view !== 'gimp' && view !== 'model') setPieceStart(false); }, [view]);
  const say = (text: string) => window.setTimeout(() => window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text } })), 150);
  const openPiece = (k: BrandKit, piece: PieceDef) => {
    if (k.pieces?.[piece.id]?.state !== 'agreed') getSidecar().setBrandPiece(k.id, piece.id, 'in_progress').catch(() => {});
    if (piece.room === 'gimp' || piece.room === 'blender') {
      setPieceStart(true);
      setView(piece.room === 'gimp' ? 'gimp' : 'model');
    }
    setDockOpen(true);
    say(`Let's make the "${piece.label}" for the "${k.name}" kit (kit ${k.id}, piece ${piece.id}).`);
  };
  const openPieceRef = useRef(openPiece);
  openPieceRef.current = openPiece;
  // Agreeing is their click. Ava hears once it's really done.
  const pendingAgree = useRef<string | null>(null);
  useEffect(() => {
    const onChange = () => {
      if (!pendingAgree.current) return;
      const done = loadKits().find(k => k.id === pendingAgree.current);
      if (done && done.status !== 'proposed') {
        pendingAgree.current = null;
        say(`I've agreed the "${done.name}" kit.`);
      }
    };
    window.addEventListener('ava-kit-changed', onChange);
    return () => window.removeEventListener('ava-kit-changed', onChange);
  }, []);
  const kitActions = useMemo<KitActions>(() => ({
    link: (id, link, project) => { getSidecar().linkBrandKit(id, link, project).catch(() => {}); },
    agree: (id) => { pendingAgree.current = id; getSidecar().agreeBrandKit(id).catch(() => {}); },
    startPiece: (k, piece) => openPieceRef.current(k, piece),
    withAva: (project) => { setDockOpen(true); say(project ? `Let's make a brand kit for my project "${project.name}" (${project.path}).` : "Let's make a new brand kit."); },
    logoFromLibrary: (kitId, path) => { getSidecar().brandLogoFromLibrary(kitId, path).catch(() => {}); },
    loadFonts: () => new Promise((resolve) => {
      const sc = getSidecar();
      const requestId = String(Date.now()) + Math.random();
      const onReply = (e: SidecarEvent) => {
        if (e.event !== 'brand_kit_fonts') return;
        const data = e as unknown as { requestId: string; installed: string[] | null; ours?: string[]; google: string[] };
        if (data.requestId !== requestId) return;
        sc.offAny(onReply);
        resolve({ installed: data.installed, ours: data.ours ?? [], google: data.google });
      };
      sc.onAny(onReply);
      sc.brandKitFonts(requestId).catch(() => { sc.offAny(onReply); resolve({ installed: null, ours: [], google: [] }); });
    }),
    installFont: (family) => new Promise((resolve) => {
      const sc = getSidecar();
      const requestId = String(Date.now()) + Math.random();
      const onReply = (e: SidecarEvent) => {
        if (e.event !== 'brand_kit_font_installed') return;
        const data = e as unknown as { requestId: string; ok: boolean; message: string };
        if (data.requestId !== requestId) return;
        sc.offAny(onReply);
        resolve({ ok: data.ok, message: data.message });
      };
      sc.onAny(onReply);
      sc.installBrandFont(requestId, family).catch(() => { sc.offAny(onReply); resolve({ ok: false, message: 'That font could not be installed.' }); });
    }),
    pieceFromLibrary: (kitId, piece, path) => { getSidecar().brandPieceFromLibrary(kitId, piece, path).catch(() => {}); },
    pieceUpload: (kitId, piece, name, dataUrl) => { getSidecar().brandPieceUpload(kitId, piece, name, dataUrl).catch(() => {}); },
    pieceRemoveFile: (kitId, piece, file) => { getSidecar().brandPieceRemove(kitId, piece, file).catch(() => {}); },
    toSrc: (value) => convertFileSrc(value),
    loadLibrary: (everything) => new Promise((resolve) => {
      const sc = getSidecar();
      const requestId = String(Date.now()) + Math.random();
      const onReply = (e: SidecarEvent) => {
        if (e.event !== 'brand_kit_library') return;
        const data = e as unknown as { requestId: string; choices: Array<{ key: string; title: string; path: string }> };
        if (data.requestId !== requestId) return;
        sc.offAny(onReply);
        resolve(data.choices.map((c) => ({ ...c, src: convertFileSrc(c.path) })));
      };
      sc.onAny(onReply);
      sc.brandKitLibrary(requestId, everything).catch(() => { sc.offAny(onReply); resolve([]); });
    }),
  }), []);
  const [designBusy, setDesignBusy] = useState(false);
  // New brief: open the chat, ready to type.
  useEffect(() => {
    const onNew = () => {
      setDockOpen(true);
      window.setTimeout(() => window.dispatchEvent(new CustomEvent('ava-design-focus')), 80);
    };
    // A card waiting for a decision takes the screen; what they say back,
    // including agreeing it, brings the chat up again.
    const onCard = () => setDockOpen(false);
    const onSay = () => setDockOpen(true);
    window.addEventListener('ava-design-new', onNew);
    window.addEventListener('ava-design-card', onCard);
    window.addEventListener('ava-design-say', onSay);
    return () => {
      window.removeEventListener('ava-design-new', onNew);
      window.removeEventListener('ava-design-card', onCard);
      window.removeEventListener('ava-design-say', onSay);
    };
  }, []);
  // A hand-off from the main chat or a lesson (open_design_studio): open its
  // room and send the request as their first message here. Taken once.
  useEffect(() => {
    const take = (opening: boolean) => {
      const h = takeStudioHandoff();
      if (!h) return;
      // On opening, the first view already came from it (useState above).
      if (h.view && !opening) setView(h.view as ViewId);
      setDockOpen(true);
      if (!h.primer) return;
      const text = h.primer;
      // After the turn that offered it has finished, or the sidecar would fold
      // this message into that turn.
      window.setTimeout(() => { void getSidecar().waitForIdle().then(() => window.dispatchEvent(new CustomEvent('ava-design-say', { detail: { text } }))); }, 150);
    };
    take(true);
    const onHandoff = () => take(false);
    window.addEventListener(STUDIO_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(STUDIO_HANDOFF_EVENT, onHandoff);
  }, []);
  // Keep the conversation mounted through the slide-down so the collapse animates.
  const [renderConv, setRenderConv] = useState(false);
  useEffect(() => {
    if (dockOpen) { setRenderConv(true); return; }
    const t2 = window.setTimeout(() => setRenderConv(false), 320);
    return () => window.clearTimeout(t2);
  }, [dockOpen]);

  // Local creative gallery — finished pieces are saved here.
  const gallery = useCreativeGallery('image');
  const voiceGallery = useCreativeGallery('voice');
  const videoGallery = useCreativeGallery('video');

  // What the right-hand panel is set to, in one line, sent with every design-lane
  // turn. Ported from the extension, where it was the half that was missing: the
  // dials were only ever a silent fallback, so Ava designed blind and her
  // arguments always won — "Lettermark" selected while a symbol rendered. Here
  // the IDE had the same fault for the same reason: the sidecar call passed
  // nothing for the panel. Now she sees it, works from it, and may change it
  // when the design calls for it.
  const designPanel = useMemo(() => {
    if (view === 'model' || view === 'gimp') return modelPanelSummary(activeModel, view === 'gimp', roomWork) + folderContextLine(libraryFolders, activeModel?.creativeId, libraryPlans);
    if (view === 'brandkit') {
      const names = (storeKits() ?? []).map(k => `"${k.name}"${k.status === 'proposed' ? ' (proposed, waiting for them)' : ''}`).join(', ');
      return `Their kits: ${names || 'none yet'}.${openKit ? ` Open on the page: "${openKit.name}" [${openKit.id}].` : ''}`;
    }
    if (view === 'image') return mediaPanelLine('image', makerOf('image'), { size: imageSize });
    if (view === 'video') return mediaPanelLine('video', videoMaker, { seconds: videoDuration, aspect: videoAspect, resolution: videoResolution });
    if (view === 'voice') return mediaPanelLine('voice', voiceMaker, { voice: voiceName, language: voiceLanguage });
    return undefined;
  }, [view, activeModel, libraryFolders, libraryPlans, roomWork, openKit, kitTick, makerOf('image'), videoMaker, voiceMaker, voiceName, voiceLanguage, imageSize, videoDuration, videoAspect, videoResolution]);
  // ── Video lane wiring ──
  // One video in flight → one parked resolver. runVideoGeneration asks the
  // sidecar to submit+poll and awaits the `asset_forge_video_result` event.
  type VideoOutcome = { ok: boolean; url?: string; error?: string };
  const videoResolverRef = useRef<((r: VideoOutcome) => void) | null>(null);
  // `resolution` is the exact route value ('720P' | '1080P'); duration is 5 | 10.
  const runVideoGeneration = useCallback((
    prompt: string, duration: string, resolution: string,
    // The design tool call this render answers, when there is one. The SIDECAR
    // resolves it directly the moment the clip lands — see the note below on
    // why nothing here may wait on a ref.
    designRequestId?: string,
    // The name Ava gave it, for the Library. Absent = derived from the prompt.
    name?: string,
  ): Promise<VideoOutcome> => {
    return new Promise<VideoOutcome>((resolve) => {
      const title = name || (prompt.trim().split(/\s+/).slice(0, 6).join(' ') || 'Video').slice(0, 60);
      // NO gallery save in here any more.
      //
      // The save and the tool reply both used to hang off this ref, which is
      // asked to survive MINUTES of rendering inside a page the operator can
      // navigate and resize. A ref does not survive a remount — and when it
      // went (measured in the extension, 28 August) the clip played on the
      // stage, was never saved, and the tool sat until its timeout claiming the
      // canvas had not responded. The save now happens in the result handler
      // from the event's own fields, and the sidecar answers the tool itself.
      videoResolverRef.current = resolve;
      setVideoSrc(null);
      setVideoGenerating(true);
      getSidecar().assetForgeVideo({ prompt, duration: Number(duration), resolution, designRequestId, title }).catch((e) => {
        videoResolverRef.current = null;
        setVideoGenerating(false);
        resolve({ ok: false, error: e instanceof Error ? e.message : 'Video generation failed' });
      });
    });
  }, []);

  // Save a picture to the local creative gallery.
  // `aiModel` is the model that generated it, for the making record. Every
  // picture saved here was generated.
  const saveToLibrary = useCallback((dataUrl: string, title: string, designType?: string, aiModel?: string) => {
    gallery.saveGenerated({ url: dataUrl, title, prompt: title, ext: 'png', designType, made: { origin: 'generated', aiModel } }).catch(() => {});
  }, [gallery]);

  // ── Image lane wiring (mirror of runVideoGeneration) — free-form Qwen-Image
  // via the sidecar with matte:false (a hero / banner keeps its background). Auto-saves on success.
  const runImageGeneration = (prompt: string, size: string, name?: string): Promise<{ ok: boolean; dataUrl?: string; error?: string; model?: string }> => {
    return new Promise((resolve) => {
      const title = name || (prompt.trim().split(/\s+/).slice(0, 6).join(' ') || 'Image').slice(0, 60);
      lastImageTitleRef.current = title;
      imageResolverRef.current = (r) => {
        if (r.ok && r.dataUrl) saveToLibrary(r.dataUrl, title, undefined, r.model); // lands in creative/images/
        resolve(r);
      };
      pendingImageRef.current = true;
      setImageSrc(null); setImageError(null);
      setImageGenerating(true);
      // Layer the active brand's style onto the free-form prompt — the kit shapes
      // everything the studio makes. Title stays off the user's original words.
      const branded = withBrandDirection(prompt, { styleTags: kit.styleTags, palette: kit.palette });
      getSidecar().assetForgeGenerate({ prompt: branded, size, matte: false }).catch((e) => {
        pendingImageRef.current = false;
        imageResolverRef.current = null;
        setImageGenerating(false);
        const err = e instanceof Error ? e.message : 'Image generation failed';
        setImageError(err);
        resolve({ ok: false, error: err });
      });
    });
  };

  // ── Voice lane wiring (Qwen3-TTS via sidecar) — park a resolver, ask the
  // sidecar to synthesise, and the asset_forge_voice_result listener fulfils it.
  // Auto-saves the finished audio into creative/voice/ on success.
  const runVoiceGeneration = (
    script: string, voice: string, language: string,
    // The two delivery parameters the speech model actually reads. Undefined
    // means "leave it alone", which is not the same as sending a neutral
    // number — the default volume is 75, not 50.
    speechRate?: number, volume?: number,
    // The design tool call this read answers, when there is one. The sidecar
    // resolves it directly — see the note below.
    designRequestId?: string,
    // The name Ava gave it, for the Library. Absent = derived from the script.
    name?: string,
    // MiniMax only.
    emotion?: string,
  ): Promise<{ ok: boolean; url?: string; error?: string }> => {
    return new Promise((resolve) => {
      const title = name || (script.trim().split(/\s+/).slice(0, 6).join(' ') || 'Voiceover').slice(0, 60);
      // NO Library save here. This ref is read AFTER the stage has updated, so
      // when it is gone the read plays and is silently never saved — the same
      // shape that lost a clip in the extension. The save now happens in the
      // result handler from the event's own fields.
      voiceResolverRef.current = resolve;
      setVoiceSrc(null); setVoiceError(null);
      setVoiceGenerating(true);
      getSidecar().assetForgeVoice({ text: script, voice, language_type: language, speech_rate: speechRate, volume, emotion, designRequestId, title }).catch((e) => {
        voiceResolverRef.current = null;
        setVoiceGenerating(false);
        const err = e instanceof Error ? e.message : 'Voice generation failed';
        setVoiceError(err);
        resolve({ ok: false, error: err });
      });
    });
  };

  // ── Design Architect tool bridge ──────────────────────────────────────────
  // Ava's design_* tools reach here via the sidecar's designControl → a
  // `design_tool` event. We run the command against this canvas with the same
  // code the UI uses, then reply via designToolResult. Held in a ref reassigned
  // every render so it always closes over fresh state.
  const cmdHandlerRef = useRef<(m: { requestId: string; command: string; args: Record<string, unknown> }) => void>(() => {});
  cmdHandlerRef.current = async (m) => {
    const reply = (ok: boolean, data?: unknown, error?: string) =>
      getSidecar().designToolResult(m.requestId, ok, data, error).catch(() => {});
    const args = m.args || {};
    try {
      if (m.command === 'brand_kit') {
        // Everything else in design_brand_kit goes straight to the store. Assigning
        // what's on the canvas is the one action only the canvas can do.
        const slot = (['primary', 'mark', 'light', 'dark'] as const).find(x => x === args.slot) ?? 'primary';
        const asset = imageSrc;
        if (!asset) { reply(false, undefined, 'There is no picture on the canvas to use. Make one in the Image room first. A logo made in the GIMP room is saved to a kit from there instead.'); return; }
        const target = (typeof args.kit_id === 'string' ? loadKits().find(k => k.id === args.kit_id) : undefined) ?? (args.kit as BrandKit | undefined) ?? activeKit();
        upsertKit({ ...target, logo: { ...(target.logo ?? {}), [slot]: asset } });
        reply(true, { name: target.name, slot });
        return;
      }
      if (m.command === 'generate_video') {
        // The name Ava suggested for it (29 Nov 2026); without one, the old derived name.
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.replace(/\s+/g, ' ').trim().slice(0, 80) : undefined;
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) { reply(false, undefined, 'A prompt is required to generate a video.'); return; }
        setView('video');
        // Her length goes through as asked: one that is too long for the maker
        // comes back refused, with the reason, instead of being cut and charged.
        const asked = Number(args.duration);
        const dur = String(Number.isFinite(asked) && asked > 0 ? Math.round(asked) : Number(videoDuration));
        setVideoDuration(String(fitClipLength(videoMaker, Number(dur))));
        // Aspect is synced to the inspector; the Wan route carries orientation via
        // the prompt (no aspect parameter), so only the resolution tier is sent.
        const asp = typeof args.aspect === 'string' && ['16:9', '9:16', '1:1'].includes(args.aspect) ? args.aspect : videoAspect;
        setVideoAspect(asp);
        const resArg = typeof args.resolution === 'string' && args.resolution.includes('1080') ? '1080p'
          : typeof args.resolution === 'string' && args.resolution.includes('720') ? '720p'
          : videoResolution;
        setVideoResolution(resArg);
        const wanRes = resArg === '1080p' ? '1080P' : '720P'; // route: '480P' | '720P' | '1080P'
        const out = await runVideoGeneration(prompt, dur, wanRes, m.requestId, name);
        // The sidecar has already answered this request; a second reply is a
        // harmless no-op there, and it covers the paths that never reach it.
        if (out.ok) reply(true, { duration: Number(dur) });
        else reply(false, undefined, out.error || 'Video generation failed.');
        return;
      }
      if (m.command === 'generate_image') {
        // The name Ava suggested for it (29 Nov 2026); without one, the old derived name.
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.replace(/\s+/g, ' ').trim().slice(0, 80) : undefined;
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) { reply(false, undefined, 'A prompt is required to generate an image.'); return; }
        setView('image');
        const size = pictureSize(args.size, imageSize);
        setImageSize(size);
        const out = await runImageGeneration(prompt, size, name);
        if (out.ok) reply(true, { size });
        else reply(false, undefined, out.error || 'Image generation failed.');
        return;
      }
      if (m.command === 'generate_voice') {
        // The name Ava suggested for it (29 Nov 2026); without one, the old derived name.
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.replace(/\s+/g, ' ').trim().slice(0, 80) : undefined;
        const script = typeof args.script === 'string' ? args.script.trim() : (typeof args.text === 'string' ? args.text.trim() : '');
        if (!script) { reply(false, undefined, 'A script is required to generate a voiceover.'); return; }
        setView('voice');
        const picked = typeof args.voice === 'string' ? studioVoice(voiceMaker, args.voice) : null;
        const voice = picked?.id ?? voiceName;
        setVoiceName(voice); setVoiceScript(script);
        const language = typeof args.language === 'string' && args.language.trim()
          ? args.language.trim() : voiceLanguage;
        setVoiceLanguage(language);
        // Ava's own numbers WIN; the dials are the fallback, so a read she has
        // not directed still follows the panel instead of ignoring it, and two
        // things never steer one control at once.
        const rate = typeof args.speech_rate === 'number' ? args.speech_rate : voiceSpeechRate(voiceSpeed);
        const vol = typeof args.volume === 'number' ? args.volume : voiceVolume(voiceLoudness);
        const emotion = typeof args.emotion === 'string' && args.emotion.trim() ? args.emotion.trim() : undefined;
        const out = await runVoiceGeneration(script, voice, language, rate, vol, m.requestId, name, emotion);
        if (out.ok) reply(true, { voice });
        else reply(false, undefined, out.error || 'Voice generation failed.');
        return;
      }
      reply(false, undefined, `Unknown design command: ${m.command}`);
    } catch (e) {
      reply(false, undefined, e instanceof Error ? e.message : 'Design command failed');
    }
  };

  // Single sidecar subscription: the pipeline result AND the design_tool bridge.
  useEffect(() => {
    const handler = (event: SidecarEvent) => {
      if (event.event === 'asset_forge_result') {
        const ok = !!event.success && !!event.dataUrl;
        if (pendingImageRef.current) {
          pendingImageRef.current = false;
          setImageGenerating(false);
          if (ok) { setImageSrc(event.dataUrl!); setDockOpen(false); }
          else setImageError(event.error || 'Generation failed');
          const resolveImg = imageResolverRef.current;
          if (resolveImg) {
            imageResolverRef.current = null;
            resolveImg(ok ? { ok: true, dataUrl: event.dataUrl, model: event.model as string | undefined } : { ok: false, error: event.error || 'Generation failed' });
          }
          return;
        }
        return;
      }
      if (event.event === 'asset_forge_video_result') {
        setVideoGenerating(false);
        const ok = !!event.success && !!event.url;
        if (ok) { setVideoSrc(event.url!); setDockOpen(false); } // clip ready → slide the chat down, reveal it
        // Save HERE, from the event's own fields. This used to live in the
        // resolver ref below, which does not survive a remount — so a clip that
        // rendered while the page re-rendered was watched and then lost.
        if (ok && event.url) {
          const savedTitle = (event.title as string | undefined)
            || ((event.prompt as string | undefined)?.trim().split(/\s+/).slice(0, 6).join(' ') || 'Video').slice(0, 60);
          videoGallery.saveGenerated({
            url: event.url, title: savedTitle,
            prompt: (event.prompt as string | undefined) || savedTitle, ext: 'mp4',
            made: { origin: 'generated', aiModel: event.model as string | undefined },
          }).catch(() => { /* the clip is on the stage either way */ });
        }
        const resolve = videoResolverRef.current;
        if (resolve) {
          videoResolverRef.current = null;
          resolve(ok ? { ok: true, url: event.url } : { ok: false, error: event.error || 'Video generation failed' });
        }
        return;
      }
      if (event.event === 'asset_forge_voice_result') {
        setVoiceGenerating(false);
        // Save HERE, from the event's own fields, and keep the WHOLE script as
        // the prompt. The extension stored the truncated title in both places,
        // so the script a read was made from was never kept at all.
        if (event.success && event.url) {
          const spoken = (event.prompt as string | undefined) || '';
          const savedTitle = (event.title as string | undefined)
            || ((spoken.trim().split(/\s+/).slice(0, 6).join(' ') || 'Voiceover').slice(0, 60));
          voiceGallery.saveGenerated({
            url: event.url, title: savedTitle, prompt: spoken || savedTitle, ext: 'mp3',
            made: { origin: 'generated', aiModel: event.model as string | undefined },
          }).catch(() => { /* the read plays either way */ });
        }
        const ok = !!event.success && !!event.url;
        if (ok) { setVoiceSrc(event.url!); setDockOpen(false); } // audio ready → reveal it
        else setVoiceError(event.error || 'Voice generation failed');
        const resolve = voiceResolverRef.current;
        if (resolve) {
          voiceResolverRef.current = null;
          resolve(ok ? { ok: true, url: event.url } : { ok: false, error: event.error || 'Voice generation failed' });
        }
        return;
      }
      if (event.event === 'design_tool' && event.requestId && event.command) {
        cmdHandlerRef.current({ requestId: event.requestId, command: event.command, args: event.args ?? {} });
      }
    };
    getSidecar().onAny(handler);
    return () => { getSidecar().offAny(handler); };
  }, []);

  const navBtn = (on: boolean): CSSProperties => ({
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 10px', borderRadius: 8,
    fontSize: 12.5, textAlign: 'left', cursor: 'pointer',
    border: `1px solid ${on ? 'color-mix(in srgb, var(--accent) 40%, transparent)' : 'transparent'}`,
    background: on ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : 'transparent',
    color: on ? 'var(--accent)' : '#a6adc8', fontWeight: on ? 400 : 300,
  });

  return (
    <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
      {/* LEFT RAIL — the three areas */}
      <nav style={{ width: 220, flexShrink: 0, borderRight: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', padding: 12, overflowY: 'auto' }}>
        {GROUPS.map(g => (
          <div key={g.labelKey} style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px 6px', fontSize: 10, letterSpacing: 1.4, textTransform: 'uppercase', fontWeight: 600, color: g.accent }}>
              <span style={{ width: 3, height: 12, borderRadius: 2, background: g.accent }} />{tt(g.labelKey, g.label)}
            </div>
            {g.items.map(it => {
              // "Soon" items aren't built yet, and these lanes can't run without
              // a key — render them inactive (non-clickable, dimmed) so the
              // sidebar never implies something works when it doesn't.
              const keyless = needsKey(it.id);
              const disabled = !!it.soon || keyless;
              return (
                <button key={it.id} onClick={disabled ? undefined : () => setView(it.id)} disabled={disabled}
                  title={keyless ? t('dash.studio.needs_key_tip') : undefined}
                  style={{ ...navBtn(view === it.id), ...(disabled ? { opacity: 0.45, cursor: 'default' } : {}) }}>
                  {it.id === 'model' ? tt('dash.studio.asset.model_both', 'Blender (Headless/MCP)') : it.id === 'gimp' ? tt('dash.studio.asset.gimp', 'GIMP (Headless)') : t(`dash.studio.asset.${it.id}`)}
                  {it.soon && <span style={{ marginLeft: 'auto', fontSize: 9, letterSpacing: 0.6, color: '#8b8398', border: `1px solid ${CARD_BORDER}`, padding: '0 6px', borderRadius: 999 }}>{t('dash.studio.soon')}</span>}
                  {!it.soon && keyless && <span style={{ marginLeft: 'auto', fontSize: 9, letterSpacing: 0.6, color: '#8b8398', border: `1px solid ${CARD_BORDER}`, padding: '0 6px', borderRadius: 999, whiteSpace: 'nowrap' }}>{t('dash.studio.needs_key')}</span>}
                </button>
              );
            })}
          </div>
        ))}
        <div style={{ marginTop: 'auto', borderTop: `1px solid ${BORDER}`, paddingTop: 8 }}>
          <button onClick={() => setView('brandkit')} style={navBtn(view === 'brandkit')}>
            Brand Kit
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 3 }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: kit.palette.primary }} />
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: kit.palette.accent }} />
            </span>
          </button>
        </div>
      </nav>

      {/* CENTRE — the stage. The dock overlays the lower part when expanded. */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative', paddingBottom: DOCK_COLLAPSED }}>
        {/* TOP BAR — model picker */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 24px', borderBottom: `1px solid ${BORDER}`, flexShrink: 0 }}>
          <RoomModelPicker />
          <div style={{ flex: 1 }} />
        </div>

        {view === 'image' ? (
          <div style={{ flex: 1, minHeight: 0, padding: '20px 24px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ marginBottom: 12 }}>
              <h2 style={{ fontSize: 17, fontWeight: 400, color: '#cdd6f4', margin: 0 }}>{t('dash.studio.image.title')}</h2>
              <p style={{ fontSize: 12, color: '#8b8398', margin: '2px 0 0' }}>{t('dash.studio.image.subtitle')}</p>
            </div>
            <div style={{ flex: 1, minHeight: 240, borderRadius: 12, border: `1px solid ${CARD_BORDER}`, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, position: 'relative', background: '#0f0a17', overflow: 'hidden' }}>
              {imageSrc && <img src={imageSrc} alt="Generated image" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />}
              {!imageSrc && !imageGenerating && (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center', padding: '0 32px', pointerEvents: 'none' }}>
                  <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></svg>
                  <div style={{ fontSize: 12, color: '#8b8398', maxWidth: 340, lineHeight: 1.6 }}>{t('dash.studio.image.hint')}</div>
                </div>
              )}
              {imageGenerating && (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, fontSize: 12.5, color: '#a6adc8' }}>
                  <div style={{ width: 22, height: 22, borderRadius: '50%', border: `2px solid ${CARD_BORDER}`, borderTopColor: 'var(--accent)', animation: 'avaSpin 0.8s linear infinite' }} />
                  Generating…
                  <style>{'@keyframes avaSpin { to { transform: rotate(360deg) } }'}</style>
                </div>
              )}
            </div>
            {imageError && <p style={{ fontSize: 12, color: '#f38ba8', marginTop: 10 }}>{imageError}</p>}
          </div>
        ) : view === 'video' ? (
          <div style={{ flex: 1, minHeight: 0, padding: '20px 24px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ marginBottom: 14 }}>
              <h2 style={{ fontSize: 17, fontWeight: 400, color: '#cdd6f4', margin: 0 }}>{t('dash.studio.video.title')}</h2>
              <p style={{ fontSize: 12, color: '#8b8398', margin: '2px 0 0' }}>{t('dash.studio.video.subtitle')}</p>
            </div>
            <VideoStage durationSec={Number(videoDuration)} src={videoSrc ?? undefined} generating={videoGenerating} />
          </div>
        ) : view === 'voice' ? (
          <div style={{ flex: 1, minHeight: 0, padding: '20px 24px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ marginBottom: 14 }}>
              <h2 style={{ fontSize: 17, fontWeight: 400, color: '#cdd6f4', margin: 0 }}>{t('dash.studio.voice.title')}</h2>
              <p style={{ fontSize: 12, color: '#8b8398', margin: '2px 0 0' }}>{t('dash.studio.voice.subtitle')}</p>
            </div>
            {voiceSrc ? (
              <audio controls src={voiceSrc} style={{ width: '100%', marginTop: 8 }} />
            ) : voiceGenerating ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, color: '#a6adc8', padding: '20px 0' }}>
                <div style={{ width: 22, height: 22, borderRadius: '50%', border: `2px solid ${CARD_BORDER}`, borderTopColor: 'var(--accent)', animation: 'avaSpin 0.8s linear infinite' }} />
                Voicing…
                <style>{'@keyframes avaSpin { to { transform: rotate(360deg) } }'}</style>
              </div>
            ) : (
              <WaveformPlayer voiceName={studioVoice(voiceMaker, voiceName)?.name ?? voiceName} durationSec={8} />
            )}
            {voiceError && <p style={{ fontSize: 12, color: '#f38ba8', marginTop: 10 }}>{voiceError}</p>}
          </div>
        ) : view === 'model' ? (
          <ModelRoom key="blender" tool="blender" startFresh={pieceStart} busy={designBusy} onActiveModel={setActiveModel} onRoster={setRoomWork} />
        ) : view === 'gimp' ? (
          <ModelRoom key="gimp" tool="gimp" startFresh={pieceStart} busy={designBusy} onActiveModel={setActiveModel} onRoster={setRoomWork} />
        ) : view === 'brandkit' ? (
          <BrandKitsPage actions={kitActions} onOpenKit={setOpenKit} />
        ) : null}

        {/* DESIGN ARCHITECT DOCK — bottom-anchored; the composer stays static while
            the conversation slides up above it (height animates COLLAPSED ⇄ 58%). */}
        <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 30, display: 'flex', flexDirection: 'column', overflow: 'hidden', transition: 'height 0.3s ease-out', height: dockOpen ? '58%' : DOCK_COLLAPSED, background: 'rgba(13,9,22,0.97)' }}>
          <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'center', paddingTop: 6, paddingBottom: 4, borderTop: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)' }}>
            <button onClick={() => setDockOpen(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 12px', borderRadius: 999, border: `1px solid ${CARD_BORDER}`, fontSize: 11, color: '#8b8398', cursor: 'pointer', background: 'rgba(13,9,22,0.92)' }}>
              <span style={{ position: 'relative', width: 14, height: 14, borderRadius: '50%', overflow: 'hidden', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 8, fontWeight: 600, color: '#fff', background: 'linear-gradient(135deg, var(--accent), #6366f1)' }}>
                A
                <img src="/ava-avatar.jpeg" alt="" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} onError={e => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />
              </span>
              Design Architect
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: dockOpen ? 'rotate(180deg)' : 'none' }} aria-hidden="true"><polyline points="18 15 12 9 6 15" /></svg>
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
            <DesignArchitectDock showMessages={renderConv} onComposerFocus={() => setDockOpen(true)} designRoom={designRoom} designPanel={designPanel} onBusyChange={setDesignBusy} />
          </div>
        </div>
      </div>

      {/* RIGHT RAIL — the inspector (image lane) */}
      {view === 'image' && (
        <aside style={{ width: 320, flexShrink: 0, borderLeft: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 18 }}>
            <Section title={t('dash.studio.output')}>
              <MadeWith maker={makerOf('image')} keys={makerKeys} cost={t('dash.studio.cost.picture', { price: pictureCost(makerOf('image')) })}
                onChoose={(m) => chooseMaker('image', m)} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.image.size')}</span>
                <Select size="sm" style={{ width: 140 }} value={imageSize} onChange={setImageSize}
                  options={PICTURE_SIZES.map((value, i) => ({ value, label: [t('dash.studio.image.square'), '16:9', '9:16'][i] }))} />
              </div>
              <p style={{ fontSize: 10.5, color: '#8b8398', marginTop: 6 }}>{t('dash.studio.image.hint')}</p>
            </Section>
          </div>
          {/* No Generate button — Ava generates. Ask her in the dock. */}
        </aside>
      )}

      {/* RIGHT RAIL — the inspector (video lane) */}
      {view === 'video' && (
        <aside style={{ width: 320, flexShrink: 0, borderLeft: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 18 }}>
            <Section title={t('dash.studio.output')}>
              <MadeWith maker={videoMaker} keys={makerKeys}
                cost={t('dash.studio.cost.clip', { price: clipCost(videoMaker, Number(videoDuration), videoResolution), seconds: videoDuration })}
                onChoose={(m) => chooseMaker('video', m)} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.video.duration')}</span>
                <Select size="sm" style={{ width: 118 }} value={videoDuration} onChange={setVideoDuration}
                  options={clipLengths(videoMaker, Number(videoDuration)).map(secs => ({ value: String(secs), label: `${secs}s` }))} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.video.aspect')}</span>
                <Select size="sm" style={{ width: 118 }} value={videoAspect} onChange={setVideoAspect}
                  options={[{ value: '16:9', label: '16:9' }, { value: '9:16', label: '9:16' }, { value: '1:1', label: '1:1' }]} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.video.resolution')}</span>
                <Select size="sm" style={{ width: 118 }} value={videoResolution} onChange={setVideoResolution}
                  options={clipResolutions(videoMaker)} />
              </div>
            </Section>

            <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{t('dash.studio.video.hint')}</p>
          </div>
        </aside>
      )}

      {/* RIGHT RAIL — the inspector (voice lane) */}
      {view === 'voice' && (
        <aside style={{ width: 320, flexShrink: 0, borderLeft: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 18 }}>
            <Section title={t('dash.studio.voice.voice')}>
              <MadeWith maker={voiceMaker} keys={makerKeys} cost={t('dash.studio.cost.voice', { price: voiceCost(voiceMaker) })}
                onChoose={(m) => chooseMaker('voice', m)} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.voice.language')}</span>
                <Select size="sm" style={{ width: 150 }} value={voiceLanguage} onChange={(v) => { setVoiceLanguage(v); setVoiceName(voiceForLanguage(voiceMaker, voiceName, v)); }}
                  options={studioLanguages(voiceMaker, voiceLanguage).map(l => ({ value: l, label: l }))} />
              </div>
              <div style={{ marginTop: 8 }}><VoicePicker maker={voiceMaker} language={voiceLanguage} value={voiceName} onChange={setVoiceName} /></div>
              <p style={{ fontSize: 10.5, color: '#8b8398', marginTop: 8 }}>{t('dash.studio.voice.about')}</p>
            </Section>

            {/* What she actually said, beside the waveform of her saying it.
                This was a read-only <textarea> whose placeholder read "Type the
                line for Ava to speak" — so it invited typing and then ignored
                it. Its own comment had already worked out why that was wrong
                ("an editable box that can never submit is worse than none")
                and shipped one anyway.
                It is a TRANSCRIPT, so it looks like one: selectable text, no
                input affordance, and an honest empty state before the first
                read. The words matter here because the operator cuts the audio
                by hand and wants them next to it. */}
            <Section title={t('dash.studio.voice.script')}>
              <div style={{ width: '100%', minHeight: 56, padding: '9px 12px', borderRadius: 8, fontSize: 12, lineHeight: 1.5, background: 'rgba(26,16,40,0.5)', color: voiceScript ? '#cdd6f4' : '#8b8398', border: `1px solid ${CARD_BORDER}`, boxSizing: 'border-box', whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text', fontStyle: voiceScript ? 'normal' : 'italic' }}>
                {voiceScript || t('dash.studio.voice.script_empty')}
              </div>
            </Section>

            {/* Delivery — the two controls that are REAL.
                There was an Emotion dial here, and both dials were turned into
                an English sentence and sent as `instructions`. That worked on
                qwen3-tts-instruct-flash. Qwen retired it, and the replacement
                accepts `instructions` and ignores them — so both dials silently
                did nothing. Emotion is gone rather than relabelled: tone has no
                numeric equivalent here and comes from the VOICE above. Pace and
                volume map to measured numeric parameters. See core/creative. */}
            <Section title={t('dash.studio.voice.delivery')}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.voice.pace')}</span>
                <Select size="sm" style={{ width: 130 }} value={voiceSpeed} onChange={setVoiceSpeed}
                  options={TTS_VOICE_SPEEDS.map(v => ({ value: v, label: t(`dash.studio.voice.pace_${v}`) }))} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: '#a6adc8', padding: '5px 0' }}>
                <span>{t('dash.studio.voice.volume')}</span>
                <Select size="sm" style={{ width: 130 }} value={voiceLoudness} onChange={setVoiceLoudness}
                  options={TTS_VOICE_VOLUMES.map(v => ({ value: v, label: t(`dash.studio.voice.vol_${v}`) }))} />
              </div>
            </Section>

            <p style={{ fontSize: 10.5, color: '#8b8398', margin: 0 }}>{t('dash.studio.voice.foot')}</p>
          </div>
        </aside>
      )}
    </div>
  );
}

// ── Design Architect DOCK chat ──────────────────────────────────────────────
// Self-contained chat on the 'design' surface (mirrors HealthRoomChat, lane
// 'design'). Local-only — no cloud. Renders its own stream; the main chat and
// other rooms ignore lane === 'design'.

interface DockAttachment { name: string; dataUri: string; mimeType: string }
interface ToolChip { name: string; status: 'running' | 'done' | 'error'; failure?: StudioFailure }
interface DockMessage { id: string; role: 'user' | 'ava' | 'error'; text: string; toolCalls?: ToolChip[] }
interface DockConfirm { id: string; question: string }

let _drid = 0;
const drid = () => `ds-${++_drid}-${Date.now()}`;

// Keys, not text — module-level, so resolved strings would freeze at import.
// Both label AND prompt are translated: the prompt is prefilled into the
// composer, and a Spanish user should not watch an English sentence appear.

// Open-Canvas Video room starters — verbatim room copy (label → prefill prompt).
const DOCK_STARTERS_VIDEO: { icon: string; key: string }[] = [
  { icon: '🎬', key: 'dash.studio.starter.video.1' },
  { icon: '📦', key: 'dash.studio.starter.video.2' },
  { icon: '🌅', key: 'dash.studio.starter.video.3' },
  { icon: '📱', key: 'dash.studio.starter.video.4' },
];

const chip = (key: string, icon = '◆') => ({ icon, key });
const DOCK_STARTERS_MODEL = [1, 2, 3, 4].map((n) => chip(`dash.studio.starter.model.${n}`));
const DOCK_STARTERS_GIMP = ['logo', 'icon', 'set', 'ui', 'sprites', 'web'].map((n) => chip(`dash.studio.starter.gimp.${n}`));
const DOCK_STARTERS_KIT = [1, 2].map((n) => chip(`dash.studio.starter.kit.${n}`));
const DOCK_STARTERS_IMAGE = [1, 2, 3, 4].map((n) => ({ ...chip(`ext.chat.starter.image.${n}`, '✦'), labelKey: `ext.chat.starter.image.${n}_l` }));

// Open-Canvas Voiceover room starters — verbatim room copy (label → prefill prompt).
const DOCK_STARTERS_VOICE: { icon: string; key: string }[] = [
  { icon: '🎙', key: 'dash.studio.starter.voice.1' },
  { icon: '🗣', key: 'dash.studio.starter.voice.2' },
  { icon: '✨', key: 'dash.studio.starter.voice.3' },
  { icon: '🧘', key: 'dash.studio.starter.voice.4' },
];

const DESIGN_CHAT_KEY = 'ava-ide-design-chat';

function DesignArchitectDock({ showMessages, onComposerFocus, designRoom = 'video', designPanel, onBusyChange }: { showMessages: boolean; onComposerFocus: () => void; designRoom?: ViewId; designPanel?: string; onBusyChange?: (busy: boolean) => void }) {
  // Persist the design conversation like every other room — it was pure local
  // state before, so it vanished on every reload / tab switch.
  const [messages, setMessages] = useState<DockMessage[]>(() => {
    try { const raw = localStorage.getItem(DESIGN_CHAT_KEY); const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; }
  });
  useEffect(() => {
    try { localStorage.setItem(DESIGN_CHAT_KEY, JSON.stringify(messages)); } catch { /* quota / disabled */ }
  }, [messages]);
  // Mirror of `messages` for the send path. `messages` changes on every stream
  // token, so reading it through a ref keeps send() out of that churn instead
  // of rebuilding the callback hundreds of times a turn.
  const messagesRef = useRef<DockMessage[]>(messages);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const [input, setInput] = useState('');
  const [talk, setTalk] = useState<boolean>(studioTalkOn);
  useEffect(() => { setStudioTalk(talk); }, [talk]);
  const [streaming, setStreaming] = useState(false);
  useEffect(() => { onBusyChange?.(streaming); }, [streaming, onBusyChange]);
  const [attachments, setAttachments] = useState<DockAttachment[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<DockConfirm | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Subscribe to the sidecar, processing ONLY design-lane events.
  useEffect(() => {
    const handler = (event: SidecarEvent) => {
      if (event.lane !== 'design') return;
      switch (event.event) {
        case 'stream_delta':
          if (event.content) {
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === 'ava') copy[copy.length - 1] = { ...last, text: last.text + event.content };
              return copy;
            });
          }
          break;
        case 'confirm_required':
          if (event.id) {
            const question = (event.profileField?.question) || (event.args?.question as string) || event.message || 'Ava needs a quick answer.';
            setPendingConfirm({ id: event.id, question });
          }
          break;
        case 'tool_call_start':
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last?.role === 'ava') copy[copy.length - 1] = { ...last, toolCalls: [...(last.toolCalls || []), { name: event.toolName || 'tool', status: 'running' }] };
            return copy;
          });
          break;
        case 'tool_call_end':
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last?.role === 'ava' && last.toolCalls) {
              const tools = [...last.toolCalls];
              const idx = tools.findIndex((tc) => tc.name === event.toolName && tc.status === 'running');
              if (idx >= 0) { tools[idx] = { ...tools[idx], status: event.success ? 'done' : 'error', ...(event.success ? {} : { failure: (event.failure as StudioFailure | undefined) ?? studioFailure(event.result) }) }; copy[copy.length - 1] = { ...last, toolCalls: tools }; }
            }
            return copy;
          });
          break;
        case 'done':
        case 'stopped':
        case 'cancelled':
          setStreaming(false);
          break;
        case 'error':
          setMessages((prev) => [...prev, { id: drid(), role: 'error', text: event.message || 'Something went wrong.' }]);
          setStreaming(false);
          break;
      }
    };
    getSidecar().onAny(handler);
    return () => { getSidecar().offAny(handler); };
  }, []);

  useEffect(() => { if (showMessages) endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, pendingConfirm]);
  // Sliding up: open at the latest message, and again once the slide has
  // finished growing the dock (a smooth scroll mid-slide stopped short).
  useEffect(() => {
    if (!showMessages) return;
    const down = () => endRef.current?.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'end' });
    const frame = requestAnimationFrame(down);
    const early = window.setTimeout(down, 160);
    const late = window.setTimeout(down, 360);
    return () => { cancelAnimationFrame(frame); window.clearTimeout(early); window.clearTimeout(late); };
  }, [showMessages]);

  const send = useCallback((raw: string) => {
    const text = raw.trim();
    // Only block a genuinely empty send. We deliberately do NOT block on
    // `streaming`: if a prior turn's terminal event never cleared it, that flag
    // would wedge the composer forever and silently swallow every send (the
    // design chat's original "nothing fires" bug). The sidecar's own isRunning
    // guard is the real concurrency control — it folds an overlapping send in
    // as context rather than dropping it.
    if (!text && attachments.length === 0) return;
    const atts = attachments.length ? attachments : undefined;
    setMessages((prev) => [...prev, { id: drid(), role: 'user', text: text || '(attachment)' }, { id: drid(), role: 'ava', text: '', toolCalls: [] }]);
    setStreaming(true);
    setInput('');
    setAttachments([]);
    const sc = getSidecar();
    // Replay the persisted conversation. The dock restores its bubbles from
    // localStorage, but the sidecar's design thread is IN-MEMORY and starts
    // empty on every app/sidecar restart — so without this Ava is answering
    // about a conversation she has never seen ("I don't have context from the
    // previous session") while the user is staring at it on screen. Same
    // contract the main chat uses. `messagesRef` is still pre-update here, so
    // this is everything BEFORE the new turn, which goes as `content`.
    const history = messagesRef.current
      .filter((m) => (m.role === 'user' || m.role === 'ava') && m.text.trim())
      .map((m) => ({ role: m.role === 'ava' ? 'assistant' : 'user', text: m.text }));
    logDiag(`design send → sendMessage(surface=design, room=${designRoom}, ready=${sc.isReady}, history=${history.length}) "${text.slice(0, 40)}"`);
    sc.sendMessage(text || '(see attachment)', atts, history.length ? history : undefined, 'design', undefined, designRoom, designPanel, talk)
      .then(() => logDiag('design send → sendMessage resolved (written to sidecar)'))
      .catch((e) => { logDiag(`design send FAILED: ${e?.message || e}`, 'error'); setStreaming(false); });
  }, [attachments, designRoom, designPanel, talk]);

  // The 3D room's "Agree the brief" says so in the conversation, as him, so
  // Ava carries on instead of waiting to be told — a real turn, visible.
  useEffect(() => {
    const onSay = (e: Event) => {
      const said = (e as CustomEvent<{ text?: string }>).detail?.text?.trim();
      if (said) send(said);
    };
    window.addEventListener('ava-design-say', onSay);
    return () => window.removeEventListener('ava-design-say', onSay);
  }, [send]);

  useEffect(() => {
    const onFocus = () => inputRef.current?.focus();
    window.addEventListener('ava-design-focus', onFocus);
    return () => window.removeEventListener('ava-design-focus', onFocus);
  }, []);

  const handleAttach = useCallback(() => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/*,.pdf,.docx,.xlsx,.pptx,.csv,.txt,.md';
    picker.multiple = true;
    picker.onchange = () => {
      if (!picker.files) return;
      for (const file of Array.from(picker.files)) {
        const reader = new FileReader();
        reader.onload = () => setAttachments((prev) => [...prev, { name: file.name, dataUri: reader.result as string, mimeType: file.type }]);
        reader.readAsDataURL(file);
      }
    };
    picker.click();
  }, []);
  const removeAttachment = useCallback((idx: number) => setAttachments((prev) => prev.filter((_, i) => i !== idx)), []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); }
  };

  const respondConfirm = useCallback((approved: boolean) => {
    // The confirm() side effect MUST live OUTSIDE the setState updater. React
    // StrictMode double-invokes updaters in dev, which fired confirm() twice for
    // the same id — the first resolved it, the second hit the sidecar as
    // "No pending confirmation" (the red error you saw, even though the answer
    // actually went through).
    const pc = pendingConfirm;
    if (!pc) return;
    setPendingConfirm(null);
    if (approved) getSidecar().confirm(pc.id, true, confirmText || undefined).catch(() => {});
    else getSidecar().confirm(pc.id, false).catch(() => {});
    setConfirmText('');
  }, [pendingConfirm, confirmText]);

  const clearRoom = useCallback(() => {
    setMessages([]);
    try { localStorage.removeItem(DESIGN_CHAT_KEY); } catch { /* ignore */ }
    setPendingConfirm(null);
    getSidecar().clear('design').catch(() => {});
  }, []);

  const hasSpoken = messages.some((m) => m.role === 'user');

  // The greeting, heading and starter chips follow the room. No name is threaded
  // into this dock, so the greeting renders "Hey — …".
  const dockStarters: { icon: string; key: string; labelKey?: string }[] = {
    video: DOCK_STARTERS_VIDEO, voice: DOCK_STARTERS_VOICE, image: DOCK_STARTERS_IMAGE,
    model: DOCK_STARTERS_MODEL, gimp: DOCK_STARTERS_GIMP, brandkit: DOCK_STARTERS_KIT,
  }[designRoom];
  const dockHeading = designRoom === 'video' ? 'Direct with Ava' : designRoom === 'voice' ? 'Voice with Ava' : designRoom === 'model' ? 'Build in 3D with Ava' : designRoom === 'gimp' ? 'Make it in GIMP with Ava' : designRoom === 'brandkit' ? 'Build your brand with Ava' : 'Compose with Ava';
  const dockGreeting = designRoom === 'video'
    ? "Hey — Design Architect here, and we're on the Open Canvas. What are we filming? Give me the shot — subject, mood, the motion you want — and I'll direct it and render it right here."
    : designRoom === 'gimp'
    ? "Hey — let's make something in GIMP. Tell me what you need and where it'll be seen: a logo, an icon or a whole set, game UI, a sprite sheet, a texture, web graphics. I'll look at what it has to sit beside, put a brief on the card for you to question, then we make it together in layers you can open and change yourself."
    : designRoom === 'model'
    ? "Hey — let's build something in 3D. Tell me what it is and where it'll live — a prop for your game, a product shot, something to print — and I'll research it, find real references and measurements, and put a brief on the card for you to question before we touch Blender. Then we build it together, step by step, and I'll talk you through every one."
    : designRoom === 'voice'
    ? "Hey — Design Architect here, on the Open Canvas. What are we voicing? Tell me the script and the kind of voice you want, and I'll narrate it for you."
    : designRoom === 'brandkit'
    ? "Hey — let's build your brand. Tell me what it's for: a game, an app, a website or a business. I'll look into it, then propose the colours, fonts and voice for you to question and agree."
    : "Hey — Design Architect here, on the Open Canvas. What are we making? Describe the image — subject, style, mood — and I'll compose it and render it right here.";

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* Clear-chat strip — only when the conversation is visible + has content */}
      {showMessages && messages.length > 0 && (
        <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end', padding: '6px 14px 0' }}>
          <button type="button" onClick={clearRoom} title={t('header.clear_chat')}
            style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 8, background: 'color-mix(in srgb, var(--accent) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: 'var(--accent)', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
            </svg>
            {t('header.clear_chat')}
          </button>
        </div>
      )}

      {/* Stream — only mounted while the dock is expanded (slide anim) */}
      {showMessages && (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
          {!hasSpoken ? (
            <div style={{ width: '100%' }}>
              <div style={{ borderRadius: 14, padding: 16, background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent) 8%, transparent), rgba(96,165,250,0.04))', border: '1px solid color-mix(in srgb, var(--accent) 22%, transparent)' }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#cdd6f4', marginBottom: 4 }}>{dockHeading}</div>
                <p style={{ fontSize: 12, lineHeight: 1.5, color: '#a6adc8', margin: '0 0 14px' }}>{dockGreeting}</p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {dockStarters.map((s) => (
                    <button key={s.key} type="button" onClick={() => { setInput(t(`${s.key}_p`)); inputRef.current?.focus(); onComposerFocus(); }}
                      style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '6px 12px', borderRadius: 8, background: 'rgba(26,16,40,0.5)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: '#cdd6f4', cursor: 'pointer' }}>
                      <span aria-hidden>{s.icon}</span>{t(s.labelKey ?? s.key)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {messages.map((m) => (
                <div key={m.id} style={{ alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start', maxWidth: '85%' }}>
                  {m.toolCalls && m.toolCalls.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                      {m.toolCalls.map((tc, i) => tc.status === 'error' ? (
                        // Plain words, never the tool's code name or its error (his ask, 25 Dec 2026).
                        <span key={i} style={{ flexBasis: '100%', display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, lineHeight: 1.5, color: '#a6adc8' }}>
                          <span aria-hidden style={{ width: 6, height: 6, borderRadius: 3, background: '#fbbf24', marginTop: 6, flexShrink: 0 }} />
                          {tt(STUDIO_FAILURE_TEXT[tc.failure ?? 'tried'].key, STUDIO_FAILURE_TEXT[tc.failure ?? 'tried'].en)}
                        </span>
                      ) : (
                        <span key={i} style={{ fontSize: 10, padding: '2px 8px', borderRadius: 6, background: 'color-mix(in srgb, var(--accent) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: tc.status === 'done' ? '#a6e3a1' : '#a78bfa' }}>
                          {tc.status === 'done' ? '✓' : '⋯'} {tc.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {(m.text || m.role !== 'ava') && (
                    <div style={{
                      fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', padding: '10px 14px', borderRadius: 10,
                      background: m.role === 'user' ? 'color-mix(in srgb, #60a5fa 13%, transparent)' : m.role === 'error' ? 'rgba(243,139,168,0.12)' : 'color-mix(in srgb, var(--accent) 6%, transparent)',
                      border: m.role === 'error' ? '1px solid rgba(243,139,168,0.3)' : 'none',
                      borderLeft: m.role === 'user' ? '2px solid color-mix(in srgb, #60a5fa 55%, transparent)' : m.role === 'error' ? undefined : '2px solid color-mix(in srgb, var(--accent) 45%, transparent)',
                      borderRight: m.role === 'user' ? '2px solid color-mix(in srgb, #60a5fa 55%, transparent)' : m.role === 'error' ? undefined : '2px solid color-mix(in srgb, var(--accent) 45%, transparent)',
                      color: m.role === 'error' ? '#f38ba8' : '#cdd6f4',
                    }}>
                      {m.text}
                    </div>
                  )}
                </div>
              ))}
              {streaming && messages[messages.length - 1]?.text === '' && !pendingConfirm && (
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8, alignSelf: 'flex-start' }}>
                  <style>{`@keyframes dsThinkPulse { 0%,80%,100% { opacity:.3; transform:scale(.8); } 40% { opacity:1; transform:scale(1); } }`}</style>
                  {/* Ava avatar — identical to the main chat's Ava row (32px, marginRight 10) */}
                  <div style={{ width: 32, height: 32, borderRadius: '50%', flexShrink: 0, marginRight: 10, overflow: 'hidden', background: 'linear-gradient(135deg, var(--accent), #6366f1)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <img src="/ava-avatar.jpeg" alt="Ava" style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={e => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />
                  </div>
                  {/* Same 7px pulsing dots + 11px status text as the main chat typing indicator */}
                  <div style={{ display: 'flex', gap: 4 }}>
                    {[0, 1, 2].map((i) => (
                      <div key={i} style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)', animation: 'dsThinkPulse 1.4s infinite', animationDelay: `${i * 0.2}s` }} />
                    ))}
                  </div>
                  <span style={{ fontSize: 11, color: '#a6adc8', marginLeft: 10 }}>Thinking…</span>
                </div>
              )}
            </div>
          )}
          {/* Inline confirmation card (ask_user / confirm) */}
          {pendingConfirm && (
            <div style={{ marginTop: 12, borderRadius: 12, padding: 14, background: 'rgba(26,16,40,0.6)', border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)' }}>
              <div style={{ fontSize: 13, color: '#cdd6f4', marginBottom: 10 }}>{pendingConfirm.question}</div>
              <input autoFocus value={confirmText} onChange={(e) => setConfirmText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') respondConfirm(true); }}
                placeholder={t('dash.studio.dock.answer_ph')}
                style={{ width: '100%', padding: '8px 12px', borderRadius: 8, fontSize: 13, background: 'rgba(26,16,40,0.5)', color: '#cdd6f4', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', outline: 'none', marginBottom: 10, boxSizing: 'border-box' }} />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => respondConfirm(false)} style={{ padding: '6px 14px', borderRadius: 8, border: `1px solid ${CARD_BORDER}`, background: 'transparent', color: '#a6adc8', fontSize: 12, cursor: 'pointer' }}>Skip</button>
                <button type="button" onClick={() => respondConfirm(true)} style={{ padding: '6px 14px', borderRadius: 8, border: 'none', background: 'var(--accent)', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Send</button>
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>
      )}

      {/* Composer — pinned at the bottom, always visible */}
      <div style={{ flexShrink: 0, borderTop: `1px solid ${BORDER}`, padding: 10 }}>
        {attachments.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            {attachments.map((att, idx) => (
              <div key={idx} style={{ position: 'relative', borderRadius: 8, overflow: 'hidden', border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)', background: 'rgba(26,16,40,0.6)' }}>
                {att.mimeType.startsWith('image/') && att.dataUri?.startsWith('data:') ? (
                  <img src={att.dataUri} alt={att.name} style={{ height: 48, maxWidth: 100, objectFit: 'cover', display: 'block' }} />
                ) : (
                  <div style={{ padding: '8px 12px', fontSize: 11, color: '#6c7086', display: 'flex', alignItems: 'center', gap: 6 }}><PhPaperclip size={12} weight="duotone" /> {att.name}</div>
                )}
                <button onClick={() => removeAttachment(idx)} style={{ position: 'absolute', top: 2, right: 2, width: 16, height: 16, borderRadius: '50%', border: 'none', background: 'rgba(0,0,0,0.7)', color: '#fff', fontSize: 10, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}>×</button>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
          <span style={{ flexShrink: 0, alignSelf: 'center', padding: '5px 10px', borderRadius: 8, background: 'linear-gradient(135deg,var(--accent),#7c3aed)', color: '#fff', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>Design</span>
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onFocus={onComposerFocus}
            rows={1}
            placeholder={talk ? tt('dash.studio.talk.placeholder', "Let's talk it through — I can update the plan, but I won't make anything") : t('dash.studio.dock.ask')}
            style={{ flex: 1, resize: 'none', minHeight: 38, maxHeight: 160, borderRadius: 8, border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', background: 'rgba(26,16,40,0.5)', color: '#cdd6f4', padding: '9px 12px', fontSize: 13, outline: 'none', fontFamily: 'inherit' }}
          />
          <button type="button" onClick={handleAttach} title={t('dash.chat.attach_file')} aria-label={t('dash.chat.attach_file')}
            style={{ flexShrink: 0, alignSelf: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 8, border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', background: 'color-mix(in srgb, var(--accent) 5%, transparent)', color: '#a6adc8', cursor: 'pointer' }}>
            <PhPaperclip size={17} weight="duotone" />
          </button>
          {/* Talk | Build — the studio's own switch, as in the extension. */}
          <div role="radiogroup" aria-label={tt('dash.chat.talk_switch_aria', 'Talk or build')}
            style={{ display: 'flex', alignItems: 'center', alignSelf: 'center', height: 36, padding: 2, borderRadius: 8, flexShrink: 0, boxSizing: 'border-box', border: '1px solid color-mix(in srgb, var(--accent) 20%, transparent)', background: 'color-mix(in srgb, var(--accent) 5%, transparent)' }}>
            {([
              { on: true, label: tt('dash.chat.talk', 'Talk'), hint: tt('dash.studio.talk.hint', 'Talk it through — Ava looks, researches and updates the plan, but makes and changes nothing') },
              { on: false, label: tt('dash.chat.build', 'Build'), hint: tt('dash.studio.build.hint', 'Build — Ava is free to make and change things') },
            ] as const).map((opt) => {
              const selected = talk === opt.on;
              return (
                <button key={opt.label} type="button" role="radio" aria-checked={selected} onClick={() => setTalk(opt.on)} title={opt.hint}
                  style={{ height: '100%', padding: '0 10px', borderRadius: 6, border: 'none', fontSize: 11, fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s',
                    background: selected ? 'linear-gradient(135deg, var(--accent), #7c3aed)' : 'transparent', color: selected ? '#fff' : '#6c7086' }}>
                  {opt.label}
                </button>
              );
            })}
          </div>
          <button type="button" disabled={streaming || (!input.trim() && attachments.length === 0)} onClick={() => send(input)}
            style={{ flexShrink: 0, alignSelf: 'center', padding: '8px 16px', borderRadius: 8, border: 'none', background: streaming || (!input.trim() && attachments.length === 0) ? 'color-mix(in srgb, var(--accent) 25%, transparent)' : 'var(--accent)', color: '#fff', fontSize: 12, fontWeight: 600, cursor: streaming || (!input.trim() && attachments.length === 0) ? 'default' : 'pointer' }}>
            {streaming ? '…' : '↑'}
          </button>
        </div>
      </div>
    </div>
  );
}
