import { useState } from 'react';
import { t, tt, useLocale } from '../lib/i18n';
import { CUISINE_GROUPS, cuisineKey, cuisineName } from '@ava/core/health/cuisines';

/**
 * Every cuisine in the library, by region (Health planning, Part 2, 22 Dec
 * 2026). What they chose sits on top; a region opens to show its cuisines, so
 * 52 choices never land on screen at once. Mirrors the extension's picker.
 */
export function CuisinePicker({ selected, onChange }: { selected: string[]; onChange: (next: string[]) => void }) {
  useLocale();
  const [open, setOpen] = useState<string | null>(null);
  const has = (slug: string) => selected.some((s) => cuisineKey(s) === slug);
  const toggle = (slug: string) => onChange(has(slug) ? selected.filter((s) => cuisineKey(s) !== slug) : [...selected, slug]);
  const group = CUISINE_GROUPS.find((g) => g.slug === open);
  const border = 'color-mix(in srgb, var(--accent) 20%, transparent)';
  const pill = (on: boolean): React.CSSProperties => ({
    borderRadius: 999, padding: '4px 10px', fontSize: 10, cursor: 'pointer',
    border: `1px solid ${on ? 'var(--accent)' : border}`,
    background: on ? 'color-mix(in srgb, var(--accent) 15%, transparent)' : 'transparent',
    color: on ? '#c084fc' : '#9b8caa',
  });
  const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 6 };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {selected.length > 0 && (
        <div style={row}>
          {selected.map((s) => (
            <button key={s} type="button" onClick={() => onChange(selected.filter((x) => x !== s))}
              aria-label={tt('health.wizard.remove', 'Remove {x}').replace('{x}', cuisineName(s))} style={pill(true)}>{cuisineName(s)} ×</button>
          ))}
        </div>
      )}
      <div style={row}>
        {CUISINE_GROUPS.map((g) => {
          const n = g.cuisines.filter((c) => has(c.slug)).length;
          return (
            <button key={g.slug} type="button" aria-expanded={open === g.slug} onClick={() => setOpen(open === g.slug ? null : g.slug)}
              style={{ borderRadius: 6, padding: '4px 8px', fontSize: 10, cursor: 'pointer', background: 'transparent', border: `1px solid ${open === g.slug ? 'var(--accent)' : border}`, color: open === g.slug ? '#e9e2f4' : '#a6adc8' }}>
              {t(g.labelKey)}{n > 0 ? ` · ${n}` : ''} {open === g.slug ? '▾' : '▸'}
            </button>
          );
        })}
      </div>
      {group && (
        <div style={{ ...row, borderRadius: 6, border: `1px solid ${border}`, padding: 8 }}>
          {group.cuisines.map((c) => (
            <button key={c.slug} type="button" aria-pressed={has(c.slug)} onClick={() => toggle(c.slug)} style={pill(has(c.slug))}>{c.name}</button>
          ))}
        </div>
      )}
    </div>
  );
}
