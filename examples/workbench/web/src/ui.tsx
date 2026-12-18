// Small pieces the views share: icons, a menu, times.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

const icon = (path: ReactNode, size = 14) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {path}
  </svg>
);

export const Icon = {
  compose: icon(
    <>
      <path d="M8.5 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-5" />
      <path d="M12.2 1.8l2 2L8 10H6V8z" />
    </>,
  ),
  bench: icon(<path d="M2.5 13.5h11M4.5 11V7.5M8 11V4M11.5 11V9" />),
  project: icon(
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M2.4 8h11.2M8 2.4c1.6 1.6 2.3 3.5 2.3 5.6S9.6 12 8 13.6C6.4 12 5.7 10.1 5.7 8S6.4 4 8 2.4z" />
    </>,
  ),
  panel: icon(
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M10 2.5v11" />
    </>,
  ),
  up: icon(<path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />),
  stop: (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <rect width="10" height="10" rx="2" fill="currentColor" />
    </svg>
  ),
  chevron: icon(<path d="M6 4l4 4-4 4" />, 12),
  down: icon(<path d="M4 6l4 4 4-4" />, 12),
  file: icon(
    <>
      <path d="M9 2H4.5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V5.5z" />
      <path d="M9 2v3.5h3.5" />
    </>,
  ),
  branch: icon(
    <>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6M11.5 7c0 2.5-3 2.5-7 4" />
    </>,
  ),
  plus: icon(<path d="M8 3v10M3 8h10" />),
  x: icon(<path d="M4 4l8 8M12 4l-8 8" />, 12),
  archive: icon(
    <>
      <rect x="2" y="3" width="12" height="3" rx="1" />
      <path d="M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3" />
    </>,
    13,
  ),
  check: icon(<path d="M3.5 8.5l3 3 6-7" />, 12),
  dot: (
    <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true">
      <circle cx="3" cy="3" r="3" fill="currentColor" />
    </svg>
  ),
};

/** A button that opens a list of choices beside it. */
export const Menu = <T extends string>({
  value,
  label,
  options,
  onChange,
  title,
  disabled,
}: {
  readonly value: T | undefined;
  readonly label: ReactNode;
  readonly options: ReadonlyArray<{
    readonly value: T;
    readonly label: ReactNode;
    readonly detail?: string | undefined;
    readonly disabled?: boolean | undefined;
    readonly group?: string | undefined;
  }>;
  readonly onChange: (value: T) => void;
  readonly title?: string;
  readonly disabled?: boolean;
}) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) {
      return;
    }
    const close = (event: MouseEvent) => {
      if (ref.current !== null && !event.composedPath().includes(ref.current)) {
        setOpen(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return (
    <div className="menu-anchor" ref={ref}>
      <button
        type="button"
        className="chip"
        title={title}
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {label}
        {Icon.down}
      </button>
      {open ? (
        <div className="menu" role="menu">
          {options.map((option, index) => {
            const header =
              option.group !== undefined && option.group !== options[index - 1]?.group
                ? option.group
                : undefined;
            return (
              <div key={option.value}>
                {header === undefined ? null : <div className="menu-group">{header}</div>}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={option.value === value}
                  disabled={option.disabled}
                  title={option.detail}
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                  }}
                >
                  <span className="menu-check">{option.value === value ? Icon.check : null}</span>
                  <span className="menu-label">
                    {option.label}
                    {option.detail === undefined ? null : <small>{option.detail}</small>}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

export const duration = (ms: number | undefined) => {
  if (ms === undefined) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  }
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
};

export const ago = (iso: string) => {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) {
    return "now";
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m`;
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)}h`;
  }
  return `${Math.floor(seconds / 86_400)}d`;
};

/** Re-renders every `ms` while `active`, for clocks. */
/** The time now, read again each `ms` while `active`. */
export const useNow = (active: boolean, ms = 1000) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
  return now;
};
