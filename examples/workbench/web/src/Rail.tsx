// The rail: projects, their threads by what changed last, and each thread's child threads nested
// under it (a thread an agent started through Nest's orchestration toolkit names its parent).
import { useState } from "react";
import type { ReactNode } from "react";

import type { ThreadInfo } from "nest";

import type { Project } from "../../shared/api.ts";
import type { Route } from "./route.ts";
import { Icon } from "./ui.tsx";

const parentOf = (thread: ThreadInfo) =>
  thread.origin.kind === "agent" ? thread.origin.parentThread : undefined;

const Status = ({ thread, unread }: { thread: ThreadInfo; unread: boolean }) => {
  switch (thread.status) {
    case "running":
    case "queued":
      return <span className="spinner" title={thread.status} />;
    case "waiting_children":
      return <span className="spinner slow" title="Waiting for its child threads" />;
    case "waiting_approval":
    case "waiting_question":
      return <span className="marker amber" title="Waiting for your approval" />;
    case "failed":
    case "interrupted":
      return <span className="marker red" title={thread.status} />;
    case "paused":
      return <span className="marker amber" title="Paused at a usage limit" />;
    default:
      return unread ? <span className="marker blue" title="New reply" /> : null;
  }
};

export const Rail = ({
  projects,
  threads,
  route,
  unread,
  connected,
  onNavigate,
  onAddProject,
  onArchive,
}: {
  projects: ReadonlyArray<Project>;
  threads: ReadonlyArray<ThreadInfo>;
  route: Route;
  unread: ReadonlySet<string>;
  connected: boolean;
  onNavigate: (route: Route) => void;
  onAddProject: (path: string) => Promise<void>;
  onArchive: (thread: string) => void;
}) => {
  const [adding, setAdding] = useState(projects.length === 0);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string>();
  const ids = new Set(threads.map((thread) => thread.id));
  const childrenOf = (id: string) =>
    threads
      .filter((thread) => parentOf(thread) === id)
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const current = route.view === "thread" ? route.thread : undefined;

  const row = (thread: ThreadInfo, depth: number): ReactNode => (
    <div key={thread.id}>
      <div
        className={`row thread-row depth-${Math.min(depth, 2)}`}
        aria-current={thread.id === current}
      >
        <button
          type="button"
          className="row-main"
          onClick={() => onNavigate({ view: "thread", thread: thread.id })}
          title={thread.title}
        >
          <span className="row-title">{thread.title}</span>
          <Status thread={thread} unread={unread.has(thread.id)} />
        </button>
        {depth === 0 ? (
          <button
            type="button"
            className="row-action"
            title="Archive"
            onClick={() => onArchive(thread.id)}
          >
            {Icon.archive}
          </button>
        ) : null}
      </div>
      {childrenOf(thread.id).map((child) => row(child, depth + 1))}
    </div>
  );

  return (
    <nav className="rail">
      <div className="rail-head">
        <span className="brand">Workbench</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-button"
          title="Bench"
          aria-pressed={route.view === "bench"}
          onClick={() => onNavigate({ view: "bench" })}
        >
          {Icon.bench}
        </button>
        <button
          type="button"
          className="icon-button"
          title="New thread (⌘K)"
          disabled={projects.length === 0}
          onClick={() => {
            const project =
              route.view === "new"
                ? route.project
                : (threads.find((t) => t.id === current)?.project ?? projects[0]?.id);
            if (project !== undefined) {
              onNavigate({ view: "new", project });
            }
          }}
        >
          {Icon.compose}
        </button>
      </div>
      <div className="rail-scroll">
        <div className="rail-label">
          <small>Projects</small>
          <button
            type="button"
            className="icon-button small"
            title="Add a project"
            onClick={() => setAdding(!adding)}
          >
            {Icon.plus}
          </button>
        </div>
        {adding ? (
          <form
            className="add-project"
            onSubmit={(event) => {
              event.preventDefault();
              setError(undefined);
              void onAddProject(path).then(
                () => {
                  setPath("");
                  setAdding(false);
                },
                (error_: unknown) =>
                  setError(error_ instanceof Error ? error_.message : String(error_)),
              );
            }}
          >
            <input
              autoFocus
              value={path}
              placeholder="/path/to/a/repository"
              onChange={(event) => setPath(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setAdding(false);
                }
              }}
            />
            {error === undefined ? null : <small className="error-text">{error}</small>}
          </form>
        ) : null}
        {projects.map((project) => {
          const own = threads
            .filter((thread) => thread.project === project.id)
            .filter((thread) => {
              const parent = parentOf(thread);
              return parent === undefined || !ids.has(parent);
            })
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return (
            <div key={project.id} className="project">
              <div
                className={`row project-row`}
                aria-current={route.view === "new" && route.project === project.id}
              >
                <button
                  type="button"
                  className="row-main"
                  title={project.path}
                  onClick={() => onNavigate({ view: "new", project: project.id })}
                >
                  <span className="project-icon">{Icon.project}</span>
                  <span className="row-title">{project.name}</span>
                  {own.length > 6 ? <small className="count">{own.length}</small> : null}
                </button>
                <button
                  type="button"
                  className="row-action"
                  title={`New thread in ${project.name}`}
                  onClick={() => onNavigate({ view: "new", project: project.id })}
                >
                  {Icon.plus}
                </button>
              </div>
              {own.map((thread) => row(thread, 0))}
            </div>
          );
        })}
      </div>
      <footer className="rail-foot">
        <span className={`marker ${connected ? "green" : "amber"}`} />
        <small>{connected ? "Live" : "Reconnecting…"}</small>
        <span className="spacer" />
        <small>{threads.length === 1 ? "1 thread" : `${threads.length} threads`}</small>
      </footer>
    </nav>
  );
};
