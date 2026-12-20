import { PaintBrushBroad as PhPaintBrush } from '@phosphor-icons/react';
import { t, useLocale } from '../lib/i18n';
import { openStudioWith } from '../lib/studio-handoff';

/**
 * Handoff card to the Creative Studio (open_design_studio), in the main chat and
 * the Learning room. Mirrors the extension's OpenDesignStudioCard. Until 20 Dec
 * 2026 the tool said a button was shown and nothing drew one.
 */
export function OpenDesignStudioCard({ args }: { args?: Record<string, unknown> }) {
  useLocale();
  return (
    <div style={{ marginTop: 8, borderRadius: 12, border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)', background: 'color-mix(in srgb, var(--accent) 6%, transparent)', padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <PhPaintBrush size={16} weight="duotone" style={{ color: 'var(--accent)' }} />
        <span style={{ fontSize: 13, fontWeight: 600, color: '#cdd6f4' }}>{t('studio.handoff.title')}</span>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 11, lineHeight: 1.5, color: '#8b8398' }}>{t('studio.handoff.body')}</p>
      <button type="button" onClick={() => openStudioWith(args?.room, args?.primer)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, borderRadius: 8, border: 'none', background: 'var(--accent)', color: '#fff', padding: '8px 14px', fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
        {t('studio.handoff.button')} <span aria-hidden>→</span>
      </button>
    </div>
  );
}
