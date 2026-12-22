// The rail: projects, each with its threads, children under the thread that started them, the
// status of each as Nest's thread row has it, and the settled threads below.
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleDotDashed,
  Clock,
  GitBranch,
  LogIn,
  MoreHorizontal,
  PanelLeft,
  Plus,
  Search,
  Settings,
  SquarePen,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { ThreadDetails, ThreadFact, ThreadPreview } from "@/components/nestcn/thread-preview";
import { plural } from "@/lib/agent-format";

import type { Project } from "../../shared/api.ts";
import {
  addProjectFlow,
  archiveThread,
  deleteThread,
  forkThread,
  newThreadIn,
  renameProject,
  removeProject,
} from "./actions.ts";
import type { ThreadInfo } from "./lib/api.ts";
import { ago, basename, rowBadge, rowStatus, statusWords, treeOf } from "./lib/model.ts";
import { THREAD_DRAG } from "./lib/mention.ts";
import type { ThreadNode } from "./lib/model.ts";
import { go, openSettings, refreshThreads, setState, useStore } from "./lib/store.ts";
import { Login } from "./Login.tsx";
import { ProjectIcon } from "./Picker.tsx";
import { workspaceOf } from "./ThreadView.tsx";
import { Menu, mod, useConfirm } from "./ui.tsx";
import type { MenuEntry } from "./ui.tsx";

/** Settled threads shown before "Show more". */
const SETTLED = 8;
const NONE: ReadonlyArray<ThreadInfo> = [];

/** A red dot for a failure the person has not seen. */
const Status = ({ thread, unread }: { readonly thread: ThreadInfo; readonly unread: boolean }) => {
  const status = rowStatus(thread, unread);
  if (status !== "failed") {
    return null;
  }
  return (
    <span className={`status ${status}`} title={statusWords[thread.status]}>
      <span className="dot" />
    </span>
  );
};

/**
 * The right of a row, where its buttons come on hover: "Working" while it runs, "Waiting" while
 * it waits on the person or its child threads, "Done" once it has finished and the person has
 * not opened it, else how long ago it changed.
 */
const RowMeta = ({ thread, unread }: { readonly thread: ThreadInfo; readonly unread: boolean }) => {
  const badge = rowBadge(thread, unread);
  if (badge === "working") {
    return (
      <span className="row-meta hide-on-hover row-badge working" title={statusWords[thread.status]}>
        <CircleDashed size={13} strokeWidth={2} />
        Working
      </span>
    );
  }
  if (badge === "waiting") {
    return (
      <span className="row-meta hide-on-hover row-badge waiting" title={statusWords[thread.status]}>
        <CircleDotDashed size={13} strokeWidth={2} />
        Waiting
      </span>
    );
  }
  if (badge === "done") {
    return (
      <span className="row-meta hide-on-hover row-badge done">
        <CircleCheck size={13} strokeWidth={2.5} />
        Done
      </span>
    );
  }
  return (
    <span className="row-meta hide-on-hover">
      {rowStatus(thread, false) === "idle" ? ago(thread.updatedAt) : ""}
    </span>
  );
};

/** What a row has no room for, beside it while it is pointed at. */
const Details = ({ thread }: { readonly thread: ThreadInfo }) => {
  const project = useStore((state) => state.projects.find(({ id }) => id === thread.project));
  const { root, worktree } = workspaceOf(thread);
  return (
    <ThreadDetails title={thread.title}>
      {project === undefined ? null : (
        <ThreadFact icon={<ProjectIcon project={project} />}>{project.name}</ThreadFact>
      )}
      {worktree && root !== undefined ? (
        <ThreadFact icon={<GitBranch />}>{basename(root)}</ThreadFact>
      ) : null}
      <ThreadFact icon={<Clock />}>
        {thread.status === "idle" ? "" : `${statusWords[thread.status]}, `}
        {plural(thread.runs, "run")}, last{" "}
        {new Date(thread.updatedAt).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        })}
      </ThreadFact>
    </ThreadDetails>
  );
};

const ThreadRow = ({
  node,
  depth,
  current,
  unread,
  onMenu,
}: {
  readonly node: ThreadNode;
  readonly depth: number;
  readonly current: string | undefined;
  readonly unread: Readonly<Record<string, true>>;
  readonly onMenu: (thread: ThreadInfo, anchor: HTMLElement) => void;
}) => {
  const { thread } = node;
  const isUnread = unread[thread.id] !== undefined;
  return (
    <>
      <ThreadPreview details={<Details thread={thread} />}>
        <div
          role="button"
          tabIndex={0}
          className={`row thread-row depth-${Math.min(depth, 2)}${thread.archived ? " archived" : ""}`}
          aria-current={current === thread.id}
          draggable
          onDragStart={(event) => {
            // Dropped on a composer, the thread goes with the message as context, as in T3.
            event.dataTransfer.setData(THREAD_DRAG, thread.id);
            event.dataTransfer.setData("text/plain", thread.title);
            event.dataTransfer.effectAllowed = "copy";
          }}
          onClick={() => go({ kind: "thread", thread: thread.id })}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              go({ kind: "thread", thread: thread.id });
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            onMenu(thread, event.currentTarget);
          }}
        >
          <span className="row-title">{thread.title}</span>
          <Status thread={thread} unread={isUnread} />
          <RowMeta thread={thread} unread={isUnread} />
          <span className="row-actions">
            <button
              type="button"
              className="icon-button"
              title={thread.archived ? "Restore" : "Settle"}
              onClick={(event) => {
                event.stopPropagation();
                void archiveThread(thread, !thread.archived);
              }}
            >
              {thread.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            </button>
            <button
              type="button"
              className="icon-button"
              title="More"
              onClick={(event) => {
                event.stopPropagation();
                onMenu(thread, event.currentTarget);
              }}
            >
              <MoreHorizontal size={14} />
            </button>
          </span>
        </div>
      </ThreadPreview>
      {node.children.map((child) => (
        <ThreadRow
          key={child.thread.id}
          node={child}
          depth={depth + 1}
          current={current}
          unread={unread}
          onMenu={onMenu}
        />
      ))}
    </>
  );
};

const ProjectGroup = ({
  project,
  threads,
  current,
  onThreadMenu,
  onProjectMenu,
}: {
  readonly project: Project;
  readonly threads: ReadonlyArray<ThreadInfo>;
  readonly current: string | undefined;
  readonly onThreadMenu: (thread: ThreadInfo, anchor: HTMLElement) => void;
  readonly onProjectMenu: (project: Project, anchor: HTMLElement) => void;
}) => {
  const collapsed = useStore((state) => state.collapsed[project.id] !== undefined);
  const unread = useStore((state) => state.unread);
  const tree = useMemo(() => treeOf(threads), [threads]);
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? tree : tree.slice(0, 12);
  const toggle = () =>
    setState((state) => {
      const { [project.id]: was, ...rest } = state.collapsed;
      return { collapsed: was === undefined ? { ...rest, [project.id]: true } : rest };
    });
  const busy = threads.some((thread) => rowStatus(thread, false) === "running");
  const waiting = threads.some((thread) => rowStatus(thread, false) === "waiting");
  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        className="row project-row"
        aria-expanded={!collapsed}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            toggle();
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onProjectMenu(project, event.currentTarget);
        }}
        title={project.path}
      >
        <span className="project-glyph">
          <ProjectIcon project={project} size={15} />
        </span>
        <span className="row-title">
          {project.name}{" "}
          {collapsed && threads.length > 0 ? <span className="count">{threads.length}</span> : null}
        </span>
        {collapsed && (busy || waiting) ? (
          <span className={`status ${waiting ? "waiting" : "running"}`}>
            {waiting ? <span className="dot" /> : <CircleDashed size={13} strokeWidth={2} />}
          </span>
        ) : null}
        <span className="row-actions">
          <button
            type="button"
            className="icon-button"
            title={`New thread in ${project.name}`}
            onClick={(event) => {
              event.stopPropagation();
              newThreadIn(project.id);
            }}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="More"
            onClick={(event) => {
              event.stopPropagation();
              onProjectMenu(project, event.currentTarget);
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </span>
        <ChevronDown size={13} className="chevron" />
      </div>
      {collapsed
        ? null
        : visible.map((node) => (
            <ThreadRow
              key={node.thread.id}
              node={node}
              depth={0}
              current={current}
              unread={unread}
              onMenu={onThreadMenu}
            />
          ))}
      {!collapsed && tree.length > 12 ? (
        <button type="button" className="row thread-row" onClick={() => setShowAll((was) => !was)}>
          <span className="row-title" style={{ color: "var(--ink-soft)" }}>
            {showAll ? "Show fewer" : `Show ${tree.length - 12} more`}
          </span>
        </button>
      ) : null}
    </div>
  );
};

export const Sidebar = ({ style }: { readonly style?: CSSProperties }) => {
  const projects = useStore((state) => state.projects);
  const threads = useStore((state) => state.threads);
  const archived = useStore((state) => state.archived);
  const showArchived = useStore((state) => state.showArchived);
  const route = useStore((state) => state.route);
  const feed = useStore((state) => state.feed);
  const loaded = useStore((state) => state.threadsLoaded);
  const current = route.kind === "thread" ? route.thread : undefined;
  const [menu, setMenu] = useState<
    { anchor: HTMLElement; entries: ReadonlyArray<MenuEntry> } | undefined
  >();
  const { confirm, element: confirmElement } = useConfirm();
  const resizing = useRef(false);

  const shown = threads;
  const [settledAll, setSettledAll] = useState(false);
  const [login, setLogin] = useState(false);
  const settled = treeOf(archived ?? NONE);
  // Who is at this Mac: the home folder's name, as T3 shows the signed-in login.
  const byProject = useMemo(() => {
    const groups = new Map<string, Array<ThreadInfo>>();
    for (const thread of shown) {
      groups.set(thread.project, [...(groups.get(thread.project) ?? []), thread]);
    }
    return groups;
  }, [shown]);
  const orphans = useMemo(
    () => shown.filter((thread) => !projects.some((project) => project.id === thread.project)),
    [shown, projects],
  );

  const threadMenu = (thread: ThreadInfo, anchor: HTMLElement) =>
    setMenu({
      anchor,
      entries: [
        { key: "open", label: "Open", onSelect: () => go({ kind: "thread", thread: thread.id }) },
        { key: "fork", label: "Fork from here", onSelect: () => void forkThread(thread.id) },
        {
          key: "archive",
          label: thread.archived ? "Restore" : "Settle",
          onSelect: () => void archiveThread(thread, !thread.archived),
        },
        { separator: true },
        {
          key: "delete",
          label: "Delete…",
          danger: true,
          onSelect: () =>
            void confirm(
              `Delete “${thread.title}”?`,
              "Its worktree goes too, when no other thread works in it. Its events stay in Nest's store.",
              "Delete",
            ).then((yes) => (yes ? deleteThread(thread) : undefined)),
        },
      ],
    });

  const projectMenu = (project: Project, anchor: HTMLElement) =>
    setMenu({
      anchor,
      entries: [
        {
          key: "new",
          label: "New thread",
          sub: `${mod}N`,
          onSelect: () => newThreadIn(project.id),
        },
        {
          key: "finder",
          label: "Show in Finder",
          onSelect: () => void window.perch?.reveal(project.path),
        },
        {
          key: "rename",
          label: "Rename…",
          onSelect: () => {
            const name = window.prompt("Project name", project.name);
            if (name !== null) {
              void renameProject(project.id, name);
            }
          },
        },
        { separator: true },
        {
          key: "remove",
          label: "Remove from Perch",
          danger: true,
          onSelect: () =>
            void confirm(
              `Remove ${project.name}?`,
              "Its folder and its threads stay where they are; Perch stops listing it.",
              "Remove",
            ).then((yes) => (yes ? removeProject(project.id) : undefined)),
        },
      ],
    });

  return (
    <aside className="sidebar" style={style}>
      <div className="sidebar-top drag">
        <button
          type="button"
          className="icon-button glass-button"
          title={`Hide sidebar (${mod}B)`}
          onClick={() => setState({ sidebar: false })}
        >
          <PanelLeft size={16} />
        </button>
        <span className="spacer" />
        <span className="glass-group">
          <button
            type="button"
            className="icon-button"
            title={`Search (${mod}K)`}
            onClick={() => setState({ palette: true })}
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title={`New thread (${mod}N)`}
            onClick={() => newThreadIn(route.kind === "home" ? route.project : undefined)}
          >
            <SquarePen size={15} />
          </button>
        </span>
      </div>
      <div className="sidebar-scroll">
        <div className="section-label">
          <span>Projects</span>
          <button
            type="button"
            className="icon-button"
            title="Add a project"
            onClick={() => addProjectFlow()}
          >
            <Plus size={14} />
          </button>
        </div>
        {projects.length === 0 && loaded ? (
          <div className="sidebar-empty">
            Add a folder to start a thread in it.
            <div style={{ marginTop: 10 }}>
              <button type="button" className="button small" onClick={() => addProjectFlow()}>
                <Plus size={13} /> Add project
              </button>
            </div>
          </div>
        ) : null}
        {projects.map((project) => (
          <ProjectGroup
            key={project.id}
            project={project}
            threads={byProject.get(project.id) ?? []}
            current={current}
            onThreadMenu={threadMenu}
            onProjectMenu={projectMenu}
          />
        ))}
        {orphans.length > 0 ? (
          <>
            <div className="section-label">
              <span>Elsewhere</span>
            </div>
            {treeOf(orphans).map((node) => (
              <ThreadRow
                key={node.thread.id}
                node={node}
                depth={0}
                current={current}
                unread={{}}
                onMenu={threadMenu}
              />
            ))}
          </>
        ) : null}
      </div>
      {settled.length > 0 ? (
        <div className="sidebar-settled">
          <button
            type="button"
            className="section-label settled-head"
            aria-expanded={showArchived}
            onClick={() => {
              setState({ showArchived: !showArchived });
              if (!showArchived) {
                void refreshThreads();
              }
            }}
          >
            <span>Settled</span>
            <span className="grow" />
            <span className="settled-count">{settled.length}</span>
            <ChevronDown size={13} className="settled-chevron" />
          </button>
          {showArchived
            ? (settledAll ? settled : settled.slice(0, SETTLED)).map((node) => (
                <ThreadRow
                  key={node.thread.id}
                  node={node}
                  depth={0}
                  current={current}
                  unread={{}}
                  onMenu={threadMenu}
                />
              ))
            : null}
          {showArchived && !settledAll && settled.length > SETTLED ? (
            <button type="button" className="row settled-more" onClick={() => setSettledAll(true)}>
              <ChevronDown size={14} />
              <span className="row-title">Show {settled.length - SETTLED} more</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="sidebar-foot">
        <button type="button" className="account" onClick={() => setLogin(true)}>
          <LogIn size={15} />
          Log in
          {feed === "live" ? null : <span className="feed-alert" title="Reconnecting to Nest…" />}
        </button>
        {login ? <Login onClose={() => setLogin(false)} /> : null}
        <button
          type="button"
          className="icon-button foot-icon"
          title={`Settings (${mod},)`}
          onClick={() => openSettings()}
        >
          <Settings size={16} />
        </button>
      </div>
      <div
        className="sidebar-resize"
        onPointerDown={(event) => {
          resizing.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (resizing.current) {
            const width = Math.min(420, Math.max(200, event.clientX));
            document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
          }
        }}
        onPointerUp={() => {
          resizing.current = false;
        }}
      />
      {menu === undefined ? null : (
        <Menu anchor={menu.anchor} entries={menu.entries} onClose={() => setMenu(undefined)} />
      )}
      {confirmElement}
    </aside>
  );
};
