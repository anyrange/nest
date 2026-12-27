// ⌘K: every thread (archived too) and project by name, and the window's commands.
import {
  Archive,
  Cog,
  FolderGit2,
  Gauge,
  FolderPlus,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Search,
  SquarePen,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";

import { addProjectFlow, newThreadIn } from "./actions.ts";
import { getState, go, openSettings, setState, useStore } from "./lib/store.ts";
import { matches } from "./Picker.tsx";
import { mod } from "./ui.tsx";

interface Entry {
  readonly key: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail?: string;
  readonly sub?: string;
  readonly run: () => void;
}

const close = () => setState({ palette: false });

export const Palette = () => {
  const threads = useStore((state) => state.threads);
  const archived = useStore((state) => state.archived);
  const projects = useStore((state) => state.projects);
  const now = useNow(true, 30_000);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const entries = useMemo((): ReadonlyArray<Entry> => {
    const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id;
    const commands: ReadonlyArray<Entry> = [
      {
        key: "new",
        icon: <SquarePen size={15} />,
        label: "New thread",
        sub: `${mod}N`,
        run: () => newThreadIn(),
      },
      {
        key: "add",
        icon: <FolderPlus size={15} />,
        label: "Add a project…",
        run: () => void addProjectFlow(),
      },
      {
        key: "sidebar",
        icon: <PanelLeft size={15} />,
        label: "Toggle sidebar",
        sub: `${mod}B`,
        run: () => setState({ sidebar: !getState().sidebar }),
      },
      {
        key: "inspector",
        icon: <PanelRight size={15} />,
        label: "Toggle changes and runs",
        sub: `${mod}I`,
        run: () => setState({ inspector: !getState().inspector }),
      },
      {
        key: "settings",
        icon: <Cog size={15} />,
        label: "Settings",
        sub: `${mod},`,
        run: () => openSettings(),
      },
      {
        key: "usage",
        icon: <Gauge size={15} />,
        label: "Usage",
        run: () => openSettings("usage"),
      },
    ];
    const threadEntries = [...threads, ...(archived ?? [])].map((thread): Entry => ({
      key: thread.id,
      icon: thread.archived ? <Archive size={15} /> : <MessageSquare size={15} />,
      label: thread.title,
      detail: projectName(thread.project),
      sub: formatAgo(Date.parse(thread.updatedAt), now),
      run: () => go({ kind: "thread", thread: thread.id }),
    }));
    const projectEntries = projects.map((project): Entry => ({
      key: project.id,
      icon: <FolderGit2 size={15} />,
      label: project.name,
      detail: project.path,
      run: () => go({ kind: "home", project: project.id }),
    }));
    const all =
      query.trim() === ""
        ? [...threadEntries.slice(0, 8), ...commands]
        : [...threadEntries, ...projectEntries, ...commands];
    return all
      .filter((entry) => matches(`${entry.label} ${entry.detail ?? ""}`, query))
      .slice(0, 60);
  }, [threads, archived, projects, query, now]);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return createPortal(
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          close();
        }
      }}
    >
      <div className="palette" role="dialog" aria-label="Search">
        <div className="palette-input">
          <Search size={17} style={{ color: "var(--ink-faint)" }} />
          <input
            autoFocus
            placeholder="Search threads, projects and commands"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => Math.min(entries.length - 1, index + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => Math.max(0, index - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                const entry = entries[active];
                if (entry !== undefined) {
                  close();
                  entry.run();
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                close();
              }
            }}
          />
        </div>
        <div className="palette-list" ref={list}>
          {entries.length === 0 ? (
            <div className="menu-label" style={{ padding: 14 }}>
              Nothing matches.
            </div>
          ) : null}
          {entries.map((entry, index) => (
            <button
              key={entry.key}
              type="button"
              data-index={index}
              className="menu-item"
              data-active={index === active}
              onMouseMove={() => setActive(index)}
              onClick={() => {
                close();
                entry.run();
              }}
            >
              {entry.icon}
              <span className="text">
                {entry.label}
                {entry.detail === undefined ? null : <small>{entry.detail}</small>}
              </span>
              {entry.sub === undefined ? null : <span className="sub">{entry.sub}</span>}
            </button>
          ))}
        </div>
        <div className="palette-foot">
          <span>↑↓ move</span>
          <span>↵ open</span>
          <span>esc close</span>
        </div>
      </div>
    </div>,
    document.body,
  );
};
