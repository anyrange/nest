// A searchable list by the button that opened it, as T3's project and model pickers are: a search
// field on top, rows with an icon, the chosen one ticked. Typing filters; arrows, Enter and Esc work.
import { Check, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { projectIcon } from "./lib/api.ts";
import type { Project } from "../../shared/api.ts";

export interface PickerItem {
  readonly key: string;
  readonly label: string;
  readonly icon?: ReactNode;
  /** Words beyond the label that the search matches, such as a path. */
  readonly keywords?: string;
  readonly trailing?: ReactNode;
  readonly checked?: boolean;
  /** Shown whatever is typed, as an action is. */
  readonly always?: boolean;
  readonly onSelect: () => void;
}

/** Whether every word of `query` is in `text`. */
export const matches = (text: string, query: string) => {
  const lower = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => lower.includes(word));
};

const matching = (items: ReadonlyArray<PickerItem>, query: string) =>
  items.filter(
    (item) => item.always === true || matches(`${item.label} ${item.keywords ?? ""}`, query),
  );

/** The rows drawn at most: a search finds those past them. */
const ROWS = 100;

/**
 * Where a popover goes by `anchor`: below it where there is room, else above, kept in
 * the window. A press outside both closes it.
 */
export const useAnchored = (
  anchor: HTMLElement,
  ref: React.RefObject<HTMLElement | null>,
  align: "start" | "end" | "center",
  onClose: () => void,
) => {
  const [position, setPosition] = useState<{ left: number; top: number } | undefined>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) {
      return;
    }
    // Which side it opens on is chosen once; if it grows after (a longer list), it grows away from
    // the anchor and stays in the window, instead of running off the bottom.
    let side: "below" | "above" | undefined;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      // A row's button is there only while the row is pointed at: it stays where it opened.
      if (side !== undefined && rect.width === 0) {
        return;
      }
      const { offsetHeight: height, offsetWidth: width } = element;
      side ??= rect.bottom + 6 + height < window.innerHeight - 8 ? "below" : "above";
      const top =
        side === "below"
          ? Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 8 - height))
          : Math.max(8, rect.top - 6 - height);
      const wanted =
        align === "end"
          ? rect.right - width
          : align === "center"
            ? rect.left + rect.width / 2 - width / 2
            : rect.left;
      setPosition({ left: Math.max(8, Math.min(wanted, window.innerWidth - width - 8)), top });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor, align, ref]);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const path = event.composedPath();
      if (!path.some((target) => target === ref.current || target === anchor)) {
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [anchor, onClose, ref]);
  return position;
};

export const Picker = ({
  anchor,
  items,
  placeholder,
  onClose,
  align = "start",
  width = 320,
}: {
  readonly anchor: HTMLElement;
  readonly items: ReadonlyArray<PickerItem>;
  readonly placeholder: string;
  readonly onClose: () => void;
  readonly align?: "start" | "end" | "center";
  readonly width?: number;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const found = matching(items, query);
  const shown = found.slice(0, ROWS);
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      shown.findIndex((item) => item.checked === true),
    ),
  );
  const position = useAnchored(anchor, ref, align, onClose);
  // The height it opened at, kept while a search narrows the list: the box does not jump.
  const [opened, setOpened] = useState<number>();
  useLayoutEffect(() => {
    if (opened === undefined && position !== undefined && ref.current !== null) {
      setOpened(ref.current.offsetHeight);
    }
  }, [opened, position]);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: PickerItem | undefined) => {
    if (item !== undefined) {
      onClose();
      item.onSelect();
    }
  };

  return createPortal(
    <div
      ref={ref}
      className="picker-pop"
      role="dialog"
      style={{
        left: position?.left ?? -9999,
        top: position?.top ?? -9999,
        width,
        ...(opened === undefined ? {} : { height: opened }),
      }}
    >
      <label className="picker-search">
        <Search size={15} />
        <input
          autoFocus
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            const next = event.target.value;
            setQuery(next);
            // What was searched for, before an action that is always there.
            const first = matching(items, next).findIndex((item) => item.always !== true);
            setActive(Math.max(0, first));
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActive((index) => Math.min(shown.length - 1, index + 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => Math.max(0, index - 1));
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(shown[active]);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }
          }}
        />
      </label>
      <div className="picker-list" ref={list}>
        {shown.map((item, index) => (
          <button
            key={item.key}
            type="button"
            data-index={index}
            className="picker-row"
            data-active={index === active}
            onMouseMove={() => setActive(index)}
            onClick={() => choose(item)}
          >
            {item.icon === undefined ? null : <span className="picker-icon">{item.icon}</span>}
            <span className="picker-label">{item.label}</span>
            {item.checked === true ? <Check size={14} className="picker-check" /> : null}
            {item.trailing}
          </button>
        ))}
        {shown.every((item) => item.always === true) && query.trim() !== "" ? (
          <div className="picker-empty">No match for “{query.trim()}”</div>
        ) : null}
        {found.length > ROWS ? (
          <div className="picker-empty">{found.length - ROWS} more: search to find them</div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
};

/** A project's own icon when it has one (a favicon, an app icon), else its kind of folder. */
export const ProjectIcon = ({
  project,
  size = 16,
}: {
  readonly project: Project;
  readonly size?: number;
}) => {
  const [icon, setIcon] = useState<{ readonly for: string; readonly url: string | undefined }>();
  useEffect(() => {
    let live = true;
    void projectIcon(project.id).then((url) => {
      if (live) {
        setIcon({ for: project.id, url });
      }
    });
    return () => {
      live = false;
    };
  }, [project.id]);
  const url = icon?.for === project.id ? icon.url : undefined;
  if (url !== undefined) {
    return (
      <img className="project-icon" src={url} alt="" width={size} height={size} draggable={false} />
    );
  }
  return <ProjectInitial name={project.name} size={size} />;
};

/** A hue for a name, the same each time: the tile of a project with no icon of its own. */
const hueOf = (name: string): number => {
  let hash = 0;
  for (const char of name) {
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) | 0;
  }
  // Steps of the golden angle, so names close in their letters land far apart on the wheel.
  return Math.round((Math.abs(hash) * 137.508) % 360);
};

/** The first letter a person sees in `name`, an emoji or an accented letter whole. */
const firstLetter = (name: string): string => {
  for (const { segment } of new Intl.Segmenter().segment(name.trim())) {
    return segment.toUpperCase();
  }
  return "?";
};

/** A project with no icon of its own: its first letter on a tile tinted by its name, as t3code. */
const ProjectInitial = ({ name, size }: { readonly name: string; readonly size: number }) => {
  const hue = hueOf(name);
  return (
    <span
      className="project-initial"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.6),
        color: `hsl(${hue} 55% 68%)`,
        background: `hsl(${hue} 30% 22%)`,
      }}
    >
      {firstLetter(name)}
    </span>
  );
};
