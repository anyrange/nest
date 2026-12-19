// An open thread: its header, its timeline and its composer. A message while a run works steers
// that run (Nest's `steer`), or with ⌘↵ is dispatched at once and waits its turn on the thread
// (Nest runs a thread's messages one at a time, in order); Stop ends the turn where it is.
import * as Schema from "effect/Schema";
import {
  Archive,
  Code2,
  Copy,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitFork,
  Minimize2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  RotateCcw,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ThreadData } from "../../shared/api.ts";
import {
  archiveThread,
  compactThread,
  deleteThread,
  forkThread,
  renameThread,
  rollbackThread,
  sendMessage,
  newThreadIn,
} from "./actions.ts";
import { Composer, useComposerSettings } from "./Composer.tsx";
import { api } from "./lib/api.ts";
import type { ThreadInfo } from "./lib/api.ts";
import { statusWords } from "./lib/model.ts";
import {
  fail,
  go,
  loadOlder,
  loadTimeline,
  refreshGit,
  setState,
  toast,
  useStore,
} from "./lib/store.ts";
import { ProjectIcon } from "./Picker.tsx";
import { runIsLive, Transcript } from "./Transcript.tsx";
import { MenuButton, mod, useConfirm } from "./ui.tsx";

const decodeData = Schema.decodeUnknownOption(ThreadData);

/** Where a thread's agent works: its worktree, else its project's directory. */
export const workspaceOf = (thread: ThreadInfo | undefined) => {
  const data = thread === undefined ? undefined : decodeData(thread.data);
  const root = data === undefined || data._tag === "None" ? undefined : data.value.root;
  return {
    root: thread?.workspace?.path ?? root,
    projectRoot: root,
    worktree: thread?.workspace?.kind === "worktree",
  };
};

const Title = ({ thread }: { readonly thread: ThreadInfo }) => {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(thread.title);
  if (editing) {
    return (
      <input
        className="title"
        autoFocus
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => {
          setEditing(false);
          if (value.trim() !== "" && value !== thread.title) {
            void renameThread(thread.id, value.trim());
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            setValue(thread.title);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <span
      className="title"
      title="Rename"
      onDoubleClick={() => {
        setValue(thread.title);
        setEditing(true);
      }}
    >
      {thread.title}
    </span>
  );
};

export const ThreadView = ({ threadId }: { readonly threadId: string }) => {
  const thread = useStore(
    (state) =>
      state.threads.find((each) => each.id === threadId) ??
      state.archived?.find((each) => each.id === threadId),
  );
  const timeline = useStore((state) => state.timelines[threadId]);
  const error = useStore((state) => state.timelineErrors[threadId]);
  const projects = useStore((state) => state.projects);
  const sidebar = useStore((state) => state.sidebar);
  const inspector = useStore((state) => state.inspector);
  const project = projects.find((each) => each.id === thread?.project);
  const parent = useStore((state) =>
    thread?.origin.kind === "agent"
      ? state.threads.find(
          (each) => each.id === (thread.origin.kind === "agent" ? thread.origin.parentThread : ""),
        )
      : undefined,
  );
  const { root, worktree } = workspaceOf(thread);
  const lastRun = timeline?.runs.at(-1);
  const liveRun = timeline?.runs.findLast((run) => runIsLive(run));
  const running = liveRun !== undefined;
  const [settings, update] = useComposerSettings(`thread.${threadId}`, {
    ...(lastRun?.model === undefined ? {} : { model: lastRun.model }),
    ...(lastRun?.effort === undefined ? {} : { effort: lastRun.effort }),
  });
  const { confirm, element } = useConfirm();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    void loadTimeline(threadId);
    pinned.current = true;
  }, [threadId]);

  // Stays at the bottom while it was at the bottom.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element !== null && pinned.current) {
      element.scrollTop = element.scrollHeight;
    }
  });

  const projectOf = thread?.project;
  useEffect(() => {
    if (projectOf !== undefined) {
      void refreshGit(projectOf);
    }
  }, [projectOf]);
  const branch = useMemo(() => {
    const report = timeline?.runs.findLast((run) => run.worktree !== undefined)?.worktree;
    return report?.branch;
  }, [timeline]);

  if (thread === undefined) {
    return (
      <div className="conversation">
        <div className={`header drag${sidebar ? "" : " collapsed-sidebar"}`} />
        <div className="inspector-empty">This thread is not here any more.</div>
      </div>
    );
  }

  const stop = () => {
    if (liveRun === undefined) {
      return;
    }
    void api
      .interrupt(liveRun.run)
      .then(async (answer) => {
        if (!answer.interrupted) {
          await api.cancel(liveRun.run);
        }
      })
      .catch(fail);
  };

  return (
    <div className="conversation">
      <div className={`header drag${sidebar ? "" : " collapsed-sidebar"}`}>
        {sidebar ? null : (
          <button
            type="button"
            className="icon-button glass-button"
            title={`Show sidebar (${mod}B)`}
            onClick={() => setState({ sidebar: true })}
          >
            <PanelLeft size={16} />
          </button>
        )}
        <div className="crumbs">
          <button
            type="button"
            className="project"
            title={`New thread in ${project?.name ?? thread.project}`}
            onClick={() => newThreadIn(thread.project)}
          >
            {project === undefined ? (
              <FolderGit2 size={14} />
            ) : (
              <ProjectIcon project={project} size={14} />
            )}
            {project?.name ?? thread.project}
          </button>
          <span className="sep">›</span>
          <Title thread={thread} />
          {worktree ? (
            <span className="chip" title={root}>
              <GitBranch size={11} />
              {branch ?? "worktree"}
            </span>
          ) : null}
          {thread.status !== "idle" ? (
            <span
              className={`chip ${thread.status === "failed" ? "bad" : thread.status.startsWith("waiting_") && thread.status !== "waiting_children" ? "warn" : "accent"}`}
            >
              {statusWords[thread.status]}
            </span>
          ) : null}
          {thread.archived ? <span className="chip">Archived</span> : null}
        </div>
        <div className="header-actions">
          <div className="glass-group">
            <MenuButton
              className="icon-button"
              title="Open in…"
              align="end"
              label={<Code2 size={15} />}
              disabled={root === undefined}
              entries={() => [
                {
                  key: "editor",
                  label: "Open in editor",
                  icon: <Code2 size={14} />,
                  onSelect: () => void api.open(root ?? "", "editor").catch(fail),
                },
                {
                  key: "finder",
                  label: "Show in Finder",
                  icon: <FolderOpen size={14} />,
                  onSelect: () => void api.open(root ?? "", "finder").catch(fail),
                },
                {
                  key: "terminal",
                  label: "Open in Terminal",
                  icon: <SquareTerminal size={14} />,
                  onSelect: () => void api.open(root ?? "", "terminal").catch(fail),
                },
                { separator: true },
                {
                  key: "copy",
                  label: "Copy path",
                  icon: <Copy size={14} />,
                  onSelect: () =>
                    void navigator.clipboard.writeText(root ?? "").then(() => toast("Copied")),
                },
              ]}
            />
            <MenuButton
              className="icon-button"
              title="Thread"
              align="end"
              label={<MoreHorizontal size={15} />}
              entries={() => [
                {
                  key: "fork",
                  label: "Fork thread",
                  icon: <GitFork size={14} />,
                  onSelect: () => void forkThread(thread.id),
                },
                {
                  key: "compact",
                  label: "Compact context",
                  icon: <Minimize2 size={14} />,
                  disabled: running,
                  onSelect: () => void compactThread(thread.id),
                },
                {
                  key: "rollback",
                  label: "Undo last run",
                  icon: <RotateCcw size={14} />,
                  disabled: running || (timeline?.runs.length ?? 0) === 0,
                  onSelect: () =>
                    void confirm(
                      "Undo the last run?",
                      "It leaves the conversation, and the workspace's files go back to how they were before it. Its checkpoint keeps what is discarded.",
                      "Undo",
                    ).then((yes) => (yes ? rollbackThread(thread.id) : undefined)),
                },
                { separator: true },
                {
                  key: "archive",
                  label: thread.archived ? "Unarchive" : "Archive",
                  icon: <Archive size={14} />,
                  onSelect: () => void archiveThread(thread, !thread.archived),
                },
                {
                  key: "delete",
                  label: "Delete…",
                  icon: <Trash2 size={14} />,
                  danger: true,
                  onSelect: () =>
                    void confirm(
                      `Delete “${thread.title}”?`,
                      "Its worktree goes too, when no other thread works in it.",
                      "Delete",
                    ).then((yes) => (yes ? deleteThread(thread) : undefined)),
                },
              ]}
            />
          </div>
          <button
            type="button"
            className="icon-button glass-button"
            aria-pressed={inspector}
            title={`Changes and runs (${mod}I)`}
            onClick={() => setState({ inspector: !inspector })}
          >
            <PanelRight size={15} />
          </button>
        </div>
      </div>
      <div
        ref={scroller}
        className="transcript"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
        }}
      >
        <div className="transcript-inner">
          {timeline?.hasMore === true ? (
            <div className="load-older">
              <button
                type="button"
                className="button ghost small"
                onClick={() => void loadOlder(threadId).catch(fail)}
              >
                Show {timeline.totalRuns - timeline.runs.length} earlier
              </button>
            </div>
          ) : null}
          {thread.forkedFrom === undefined ? null : (
            <div className="marker">
              Forked from{" "}
              <button
                type="button"
                className="button ghost small"
                onClick={() => go({ kind: "thread", thread: thread.forkedFrom?.thread ?? "" })}
              >
                the original thread
              </button>
            </div>
          )}
          {error !== undefined ? <div className="problem">{error}</div> : null}
          {timeline === undefined && error === undefined ? (
            <div className="thinking">
              <span className="spinner" /> Loading
            </div>
          ) : null}
          {timeline === undefined ? null : (
            <Transcript
              runs={timeline.runs}
              root={root}
              thread={threadId}
              parent={timeline.hasMore ? undefined : parent}
            />
          )}
        </div>
      </div>
      <div className="composer-wrap">
        <Composer
          draftKey={`thread.${threadId}`}
          settings={settings}
          onSettings={update}
          project={thread.project}
          root={root}
          running={running}
          placeholder="Ask anything. @ files or threads"
          autoFocus
          onSend={async (message, attachments, sendSettings) => {
            try {
              await sendMessage(threadId, message, sendSettings, attachments);
              pinned.current = true;
              return true;
            } catch (error_) {
              fail(error_);
              return false;
            }
          }}
          onSteer={async (message, attachments) => {
            if (liveRun === undefined) {
              return false;
            }
            try {
              const answer = await api.steer(
                liveRun.run,
                message,
                crypto.randomUUID(),
                attachments,
              );
              if (answer.outcome === "queued") {
                toast("It could not take it now, so it is the next message");
              } else if (answer.outcome === "cancelled") {
                toast("The run ended before it could take it", "error");
              }
              pinned.current = true;
              return true;
            } catch (error_) {
              fail(error_);
              return false;
            }
          }}
          onQueue={(message, attachments, sendSettings) => {
            void sendMessage(threadId, message, sendSettings, attachments)
              .then(() => toast("Queued after the run in progress"))
              .catch(fail);
          }}
          onStop={stop}
        />
      </div>
      {element}
    </div>
  );
};
