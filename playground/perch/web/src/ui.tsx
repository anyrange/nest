// Small parts every view uses: a menu anchored to what opened it, a dialog, a confirm, keys.
import { Check } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export interface MenuItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly detail?: ReactNode;
  readonly sub?: ReactNode;
  readonly icon?: ReactNode;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly onSelect: () => void;
}

export type MenuEntry =
  | MenuItem
  | { readonly separator: true }
  | { readonly label: string; readonly heading: true };

const isItem = (entry: MenuEntry): entry is MenuItem => "onSelect" in entry;

/** A menu by an element, below it where there is room, else above. Arrows, Enter and Esc work. */
export const Menu = ({
  anchor,
  entries,
  onClose,
  align = "start",
  width,
}: {
  readonly anchor: HTMLElement;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly onClose: () => void;
  readonly align?: "start" | "end";
  readonly width?: number;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const items = entries.filter(isItem).filter((item) => item.disabled !== true);
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      items.findIndex((item) => item.checked === true),
    ),
  );
  const [position, setPosition] = useState<{ left: number; top: number } | undefined>();

  useLayoutEffect(() => {
    const menu = ref.current;
    if (menu === null) {
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const height = menu.offsetHeight;
    const menuWidth = menu.offsetWidth;
    const below = rect.bottom + 6 + height < window.innerHeight - 8;
    const top = below ? rect.bottom + 6 : Math.max(8, rect.top - 6 - height);
    const left =
      align === "end"
        ? Math.max(8, rect.right - menuWidth)
        : Math.min(rect.left, window.innerWidth - menuWidth - 8);
    setPosition({ left, top });
  }, [anchor, align]);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const path = event.composedPath();
      if (!path.some((target) => target === ref.current || target === anchor)) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((index) => (index + 1) % Math.max(1, items.length));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => (index - 1 + items.length) % Math.max(1, items.length));
      } else if (event.key === "Enter") {
        event.preventDefault();
        const item = items[active];
        if (item !== undefined) {
          onClose();
          item.onSelect();
        }
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose, items, active]);

  return createPortal(
    <div
      ref={ref}
      className="menu"
      role="menu"
      style={{
        left: position?.left ?? -9999,
        top: position?.top ?? -9999,
        ...(width === undefined ? {} : { width }),
      }}
    >
      {entries.map((entry, index) => {
        if ("separator" in entry) {
          return <hr key={`sep-${index}`} />;
        }
        if ("heading" in entry) {
          return (
            <div key={`h-${entry.label}`} className="menu-label">
              {entry.label}
            </div>
          );
        }
        const at = items.indexOf(entry);
        return (
          <button
            key={entry.key}
            type="button"
            role="menuitem"
            className={`menu-item${entry.danger === true ? " danger" : ""}`}
            data-active={at === active}
            disabled={entry.disabled}
            onMouseEnter={() => setActive(at)}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
          >
            {entry.checked === undefined ? (
              entry.icon
            ) : (
              <span className="check">{entry.checked ? <Check size={14} /> : null}</span>
            )}
            <span className="text">
              {entry.label}
              {entry.detail === undefined ? null : <small>{entry.detail}</small>}
            </span>
            {entry.sub === undefined ? null : <span className="sub">{entry.sub}</span>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
};

/** A button that opens a menu. */
export const MenuButton = ({
  className,
  label,
  title,
  entries,
  align,
  width,
  disabled,
}: {
  readonly className: string;
  readonly label: ReactNode;
  readonly title?: string;
  readonly entries: () => ReadonlyArray<MenuEntry>;
  readonly align?: "start" | "end";
  readonly width?: number;
  readonly disabled?: boolean;
}) => {
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={setButton}
        type="button"
        className={className}
        title={title}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((was) => !was)}
      >
        {label}
      </button>
      {open && button !== null ? (
        <Menu
          anchor={button}
          entries={entries()}
          onClose={() => setOpen(false)}
          {...(align === undefined ? {} : { align })}
          {...(width === undefined ? {} : { width })}
        />
      ) : null}
    </>
  );
};

export const Dialog = ({
  children,
  onClose,
}: {
  readonly children: ReactNode;
  readonly onClose: () => void;
}) => {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return createPortal(
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true">
        {children}
      </div>
    </div>,
    document.body,
  );
};

/** Asks before something that cannot be undone. */
export const useConfirm = () => {
  const [asking, setAsking] = useState<
    | {
        readonly title: string;
        readonly body: string;
        readonly action: string;
        readonly danger: boolean;
        readonly resolve: (yes: boolean) => void;
      }
    | undefined
  >();
  const confirm = useCallback(
    (title: string, body: string, action: string, danger = true) =>
      new Promise<boolean>((resolve) => {
        setAsking({ title, body, action, danger, resolve });
      }),
    [],
  );
  const element =
    asking === undefined ? null : (
      <Dialog
        onClose={() => {
          asking.resolve(false);
          setAsking(undefined);
        }}
      >
        <h2>{asking.title}</h2>
        <p>{asking.body}</p>
        <div className="actions">
          <button
            type="button"
            className="button ghost"
            onClick={() => {
              asking.resolve(false);
              setAsking(undefined);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            autoFocus
            className={`button ${asking.danger ? "danger" : "primary"}`}
            onClick={() => {
              asking.resolve(true);
              setAsking(undefined);
            }}
          >
            {asking.action}
          </button>
        </div>
      </Dialog>
    );
  return { confirm, element };
};

export const isMac = navigator.platform.toLowerCase().includes("mac");
export const mod = isMac ? "⌘" : "Ctrl";

/** Whether a key event has the platform's command key (⌘ on a Mac, Ctrl elsewhere). */
export const hasMod = (event: KeyboardEvent | React.KeyboardEvent) =>
  isMac ? event.metaKey : event.ctrlKey;

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter((part) => part !== "")
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "?";

/** Perch's mark: a bird on a branch, in a few strokes. */
export const Mark = ({
  size = 18,
  className,
}: {
  readonly size?: number;
  readonly className?: string;
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M3 25.5h26"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      opacity=".45"
    />
    <path
      d="M9.5 21c0-5.4 3.8-9.6 8.6-9.6 1.2 0 2.3.2 3.2.7l3.2-2.2.2 3.9c1.2 1.6 1.8 3.6 1.8 5.6 0 .6 0 1.1-.1 1.6H9.5Z"
      fill="var(--ink-2)"
    />
    <circle cx="20.6" cy="15.2" r="1.2" fill="var(--ground)" />
    <path d="M14 21v4.5M18 21v4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);
