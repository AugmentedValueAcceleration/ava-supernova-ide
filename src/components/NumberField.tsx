import type { CSSProperties } from 'react';

/**
 * A number input with OUR stepper instead of the browser's grey Windows
 * spinner (flagged by the operator on the model-profile editor, 8 Dec 2026).
 * The native control is kept (keyboard arrows, validation) with its spinner
 * hidden via the `ava-number` class (index.css); the two chevrons nudge by
 * `step`, inside `min`..`max`. The IDE twin of the extension's NumberField.
 */
interface NumberFieldProps {
  value: string;
  onChange: (next: string) => void;
  step?: number;
  min?: number;
  max?: number;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  inputMode?: 'numeric' | 'decimal';
  style?: CSSProperties;
}

const chevron: CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', height: 11, width: 20,
  border: 'none', background: 'transparent', cursor: 'pointer', color: '#6c7086', padding: 0, lineHeight: 0,
};

export function NumberField({ value, onChange, step = 1, min = 0, max, placeholder, disabled, title, inputMode = 'numeric', style }: NumberFieldProps) {
  const nudge = (dir: 1 | -1) => {
    const cur = value.trim() === '' ? 0 : Number(value);
    if (!Number.isFinite(cur)) return;
    onChange(String(Math.min(max ?? Infinity, Math.max(min, Math.round((cur + dir * step) * 100) / 100))));
  };
  const hover = (on: boolean) => (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.color = on && !disabled ? 'var(--accent)' : '#6c7086'; };
  return (
    <span
      title={title}
      style={{
        display: 'inline-flex', alignItems: 'stretch', width: '100%', boxSizing: 'border-box', borderRadius: 6,
        border: '1px solid color-mix(in srgb, var(--accent) 18%, transparent)', background: 'rgba(10, 6, 18, 0.8)',
        opacity: disabled ? 0.5 : 1, ...style,
      }}
      onFocus={e => { e.currentTarget.style.borderColor = 'var(--accent)'; }}
      onBlur={e => { e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--accent) 18%, transparent)'; }}
    >
      <input
        type="number"
        className="ava-number"
        value={value}
        step={step}
        min={min}
        max={max}
        disabled={disabled}
        inputMode={inputMode}
        placeholder={placeholder}
        onChange={e => onChange(e.target.value)}
        style={{ minWidth: 0, flex: 1, background: 'transparent', border: 'none', outline: 'none', padding: '6px 8px', color: '#cdd6f4', fontSize: 12, fontFamily: 'monospace' }}
      />
      <span style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', paddingRight: 4 }} aria-hidden="true">
        <button type="button" tabIndex={-1} disabled={disabled} style={chevron} onClick={() => nudge(1)} onMouseEnter={hover(true)} onMouseLeave={hover(false)}>
          <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="m6 15 6-6 6 6" /></svg>
        </button>
        <button type="button" tabIndex={-1} disabled={disabled} style={chevron} onClick={() => nudge(-1)} onMouseEnter={hover(true)} onMouseLeave={hover(false)}>
          <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
        </button>
      </span>
    </span>
  );
}
