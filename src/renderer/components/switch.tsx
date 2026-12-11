import { useId } from 'react';

/** A pill-shaped on/off switch. It is controlled: it shows `checked` and only asks for a change through `onChange`, so the caller decides whether the change happens. */
export function Switch({ checked, onChange, label, disabled, className }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean; className?: string }) {
  const id = useId();
  return (
    <span className={`switch-row${className ? ` ${className}` : ''}`}>
      <button type="button" id={id} role="switch" aria-checked={checked} className="switch" disabled={disabled}
        onClick={() => onChange(!checked)}><span className="switch-knob" aria-hidden="true" /></button>
      <label htmlFor={id}>{label}</label>
    </span>
  );
}
