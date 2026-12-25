// The rail: projects, each with its threads, the status of each as Nest's thread row has it, and
// the settled threads below.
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
import { memo, useCallback, useMemo, useRef, useState } from "react";

import { ThreadDetails, ThreadFact, ThreadPreview } from "@/components/nestcn/thread-preview";
import { useNow } from "@/hooks/use-now";
import { basename, formatAgo, plural } from "@/lib/agent-format";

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
import { rowBadge, rowStatus, statusWords } from "./lib/model.ts";
import { THREAD_DRAG } from "./lib/mention.ts";
import { go, openSettings, refreshThreads, setState, useStore } from "./lib/store.ts";
import { machine } from "./lib/persist.ts";
import { Login } from "./Login.tsx";
import { MachinePicker } from "./Machines.tsx";
import { ProjectIcon } from "./Picker.tsx";
import { workspaceOf } from "./ThreadView.tsx";
import { Dialog, Menu, mod, useConfirm } from "./ui.tsx";
import type { MenuEntry } from "./ui.tsx";

/** Settled threads shown before "Show more". */
const SETTLED = 8;
const NONE: ReadonlyArray<ThreadInfo> = [];

/** A red dot for a failure the person has not seen. */
const Status = ({ thread, unread }: { readonly thread: ThreadInfo; readonly unread: boolean }) =>
  rowStatus(thread, unread) === "failed" ? (
    <span className="status failed" title={statusWords[thread.status]}>
      <span className="dot" />
    </span>
  ) : null;

const Ago = ({ at }: { readonly at: string }) => formatAgo(Date.parse(at), useNow(true, 30_000));

/** Whether a key pressed in a row is Enter on the row itself, and not on a button in it. */
const isEnter = (event: React.KeyboardEvent) =>
  event.key === "Enter" && event.target === event.currentTarget;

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
      {rowStatus(thread, false) === "idle" ? <Ago at={thread.updatedAt} /> : null}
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

type OnThreadMenu = (thread: ThreadInfo, anchor: HTMLElement) => void;

/** Renders when its own thread changes, or is opened, or left: not with the list. */
const ThreadRow = memo(function ThreadRow({
  thread,
  quiet = false,
  onMenu,
}: {
  readonly thread: ThreadInfo;
  /** Without the marks of what the person has not seen. */
  readonly quiet?: boolean;
  readonly onMenu: OnThreadMenu;
}) {
  const current = useStore(({ route }) => route.kind === "thread" && route.thread === thread.id);
  const isUnread = useStore((state) => !quiet && state.unread[thread.id] !== undefined);
  return (
    <ThreadPreview details={<Details thread={thread} />}>
      <div
        role="button"
        tabIndex={0}
        className={`row thread-row${thread.archived ? " archived" : ""}`}
        aria-current={current}
        draggable
        onDragStart={(event) => {
          // Dropped on a composer, the thread goes with the message as context, as in T3.
          event.dataTransfer.setData(THREAD_DRAG, thread.id);
          event.dataTransfer.setData("text/plain", thread.title);
          event.dataTransfer.effectAllowed = "copy";
        }}
        onClick={() => go({ kind: "thread", thread: thread.id })}
        onKeyDown={(event) => {
          if (isEnter(event)) {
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
  );
});

const ProjectGroup = ({
  project,
  threads,
  onThreadMenu,
  onProjectMenu,
}: {
  readonly project: Project;
  readonly threads: ReadonlyArray<ThreadInfo>;
  readonly onThreadMenu: OnThreadMenu;
  readonly onProjectMenu: (project: Project, anchor: HTMLElement) => void;
}) => {
  const collapsed = useStore((state) => state.collapsed[project.id] !== undefined);
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? threads : threads.slice(0, 12);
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
          if (isEnter(event)) {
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
        : visible.map((thread) => (
            <ThreadRow key={thread.id} thread={thread} onMenu={onThreadMenu} />
          ))}
      {!collapsed && threads.length > 12 ? (
        <button type="button" className="row thread-row" onClick={() => setShowAll((was) => !was)}>
          <span className="row-title" style={{ color: "var(--ink-soft)" }}>
            {showAll ? "Show fewer" : `Show ${threads.length - 12} more`}
          </span>
        </button>
      ) : null}
    </div>
  );
};

const RenameProject = ({
  project,
  onClose,
}: {
  readonly project: Project;
  readonly onClose: () => void;
}) => {
  const [name, setName] = useState(project.name);
  return (
    <Dialog onClose={onClose} label="Rename the project">
      <form
        className="machine-form"
        onSubmit={(event) => {
          event.preventDefault();
          onClose();
          void renameProject(project.id, name);
        }}
      >
        <label>
          <span>Project name</span>
          <input
            autoFocus
            value={name}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="actions">
          <button type="button" className="button ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={name.trim() === ""}>
            Rename
          </button>
        </div>
      </form>
    </Dialog>
  );
};

export const Sidebar = () => {
  const projects = useStore((state) => state.projects);
  const threads = useStore((state) => state.threads);
  const archived = useStore((state) => state.archived);
  const showArchived = useStore((state) => state.showArchived);
  const feed = useStore((state) => state.feed);
  const loaded = useStore((state) => state.threadsLoaded);
  const [menu, setMenu] = useState<
    { anchor: HTMLElement; entries: ReadonlyArray<MenuEntry> } | undefined
  >();
  const { confirm, element: confirmElement } = useConfirm();
  const resizing = useRef(false);

  const [settledAll, setSettledAll] = useState(false);
  const [login, setLogin] = useState(false);
  const [renaming, setRenaming] = useState<Project>();
  const settled = archived ?? NONE;
  const byProject = useMemo(() => {
    const groups = new Map<string, Array<ThreadInfo>>();
    for (const thread of threads) {
      const group = groups.get(thread.project);
      if (group === undefined) {
        groups.set(thread.project, [thread]);
      } else {
        group.push(thread);
      }
    }
    return groups;
  }, [threads]);
  const orphans = useMemo(
    () => threads.filter((thread) => !projects.some((project) => project.id === thread.project)),
    [threads, projects],
  );

  const threadMenu = useCallback(
    (thread: ThreadInfo, anchor: HTMLElement) =>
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
      }),
    [confirm],
  );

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
        ...(machine === undefined
          ? [
              {
                key: "finder",
                label: "Show in Finder",
                onSelect: () => void window.perch?.reveal(project.path),
              },
            ]
          : []),
        {
          key: "rename",
          label: "Rename…",
          onSelect: () => setRenaming(project),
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
    <aside className="sidebar">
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
            onClick={() => newThreadIn()}
          >
            <SquarePen size={15} />
          </button>
        </span>
      </div>
      <MachinePicker />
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
            threads={byProject.get(project.id) ?? NONE}
            onThreadMenu={threadMenu}
            onProjectMenu={projectMenu}
          />
        ))}
        {orphans.length > 0 ? (
          <>
            <div className="section-label">
              <span>Elsewhere</span>
            </div>
            {orphans.map((thread) => (
              <ThreadRow key={thread.id} thread={thread} quiet onMenu={threadMenu} />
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
            ? (settledAll ? settled : settled.slice(0, SETTLED)).map((thread) => (
                <ThreadRow key={thread.id} thread={thread} quiet onMenu={threadMenu} />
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
      {renaming === undefined ? null : (
        <RenameProject project={renaming} onClose={() => setRenaming(undefined)} />
      )}
    </aside>
  );
};
