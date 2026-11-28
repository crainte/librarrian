import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx("rounded-lg border border-line bg-surface", className)}>{children}</div>;
}

export function CardHeader({ title, action, subtitle }: { title: ReactNode; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-line px-4 py-3">
      <div>
        <h2 className="text-[13px] font-semibold">{title}</h2>
        {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger" };
export function Button({ variant = "ghost", className, ...p }: BtnProps) {
  const v = {
    primary: "bg-accent text-[#08140e] hover:brightness-110",
    ghost: "border border-line bg-raised hover:border-muted",
    danger: "border border-line bg-raised text-bad hover:border-bad",
  }[variant];
  return (
    <button
      {...p}
      className={cx(
        "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold transition disabled:opacity-50",
        v,
        className,
      )}
    />
  );
}

export function Field({ label, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="block text-xs text-muted">
      {label}
      <input
        {...p}
        className="mt-1 block w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm text-fg outline-none placeholder:text-muted/50 focus:border-accent"
      />
    </label>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cx("relative h-5 w-9 rounded-full transition", checked ? "bg-accent" : "bg-line")}
    >
      <span className={cx("absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all", checked ? "left-4.5" : "left-0.5")} />
    </button>
  );
}

export function Badge({ tone = "muted", children }: { tone?: "ok" | "warn" | "bad" | "muted" | "accent" | "info"; children: ReactNode }) {
  const t = {
    ok: "text-ok bg-ok/10",
    warn: "text-warn bg-warn/10",
    bad: "text-bad bg-bad/10",
    accent: "text-accent bg-accent/10",
    info: "text-info bg-info/10",
    muted: "text-muted bg-line/60",
  }[tone];
  return <span className={cx("inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold leading-4", t)}>{children}</span>;
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <p className="text-sm font-medium">{title}</p>
      {hint && <p className="max-w-sm text-xs text-muted">{hint}</p>}
      {action}
    </div>
  );
}

/** The one filter/tab button used on every page. `count` is shown dimmed after the label. */
export function Pill({ active, count, children, className, ...p }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-pressed"> & { active: boolean; count?: ReactNode }) {
  return (
    <button
      {...p}
      aria-pressed={active}
      className={cx("rounded-md border px-2.5 py-1 text-[12px] transition", active ? "border-accent/60 bg-accent/10 text-accent" : "border-line text-muted hover:text-fg", className)}
    >
      {children}{count !== undefined && <> <span className="tnum">{count}</span></>}
    </button>
  );
}

/** Right-aligned dropdown that sits at the end of a filter row. */
export function FilterSelect({ className, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...p} className={cx("ml-auto rounded-md border border-line bg-raised px-2 py-1 text-[12px]", className)} />;
}

/** A row of Pills and an optional trailing control. */
export function FilterRow({ label, children }: { label: string; children: ReactNode }) {
  return <fieldset className="m-0 mb-3 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0" aria-label={label}>{children}</fieldset>;
}

/** Number input with its own − and + buttons instead of the browser's spinner arrows. */
export function NumberField({ value, onChange, min, max, label, className }: { value: string; onChange: (v: string) => void; min: number; max: number; label: string; className?: string }) {
  const step = (d: number) => onChange(String(Math.min(max, Math.max(min, (Number(value) || min) + d))));
  const btn = "flex w-9 items-center justify-center text-muted transition hover:bg-line/60 hover:text-fg disabled:opacity-40";
  return (
    <div className={cx("mt-1 inline-flex overflow-hidden rounded-lg border border-line bg-bg text-sm focus-within:border-accent", className)}>
      <button type="button" aria-label={`Decrease ${label}`} className={cx(btn, "border-r border-line")} disabled={Number(value) <= min} onClick={() => step(-1)}>−</button>
      <input
        type="number" inputMode="numeric" min={min} max={max} value={value} aria-label={label}
        onChange={(e) => onChange(e.target.value)}
        className="num-plain min-w-0 flex-1 bg-transparent px-1 py-2 text-center text-fg tnum outline-none"
      />
      <button type="button" aria-label={`Increase ${label}`} className={cx(btn, "border-l border-line")} disabled={Number(value) >= max} onClick={() => step(1)}>+</button>
    </div>
  );
}
