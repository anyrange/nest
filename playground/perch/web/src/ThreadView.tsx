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
import { useEffect, useRef, useState } from "react";

import { ContextMeter } from "@/components/nestcn/context-meter";
import { Conversation } from "@/components/nestcn/conversation";
import { Notice } from "@/components/nestcn/notice";
import { TimelineDivider } from "@/components/nestcn/timeline-divider";
import { Working } from "@/components/nestcn/working";
import { plural } from "@/lib/agent-format";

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
import type { SendSettings, ThreadInfo, Timeline } from "./lib/api.ts";
import {
  fail,
  getState,
  go,
  loadOlder,
  loadTimeline,
  setState,
  toast,
  useStore,
} from "./lib/store.ts";
import { isLive, keyOf, selectionOf } from "./lib/model.ts";
import { machine } from "./lib/persist.ts";
import { ProjectIcon } from "./Picker.tsx";
import { Transcript } from "./Transcript.tsx";
import { MenuButton, mod, useConfirm } from "./ui.tsx";

const ENDED: ReadonlySet<ThreadInfo["status"]> = new Set(["idle", "failed", "interrupted"]);

const decodeData = Schema.decodeUnknownOption(ThreadData);

/** Where a thread works: its worktree, else its project's directory. */
export const workspaceOf = (thread: ThreadInfo | undefined) => {
  const data = thread === undefined ? undefined : decodeData(thread.data);
  const root = data === undefined || data._tag === "None" ? undefined : data.value.root;
  return {
    root: thread?.workspace?.path ?? root,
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

/** What the view around the transcript shows of its timeline, which a delta does not change. */
const useOutline = (thread: string) => {
  const of = <T,>(select: (timeline: Timeline) => T) =>
    // oxlint-disable-next-line react-hooks/rules-of-hooks -- always the same calls, in the same order
    useStore((state) => {
      const timeline = state.timelines[thread];
      return timeline === undefined ? undefined : select(timeline);
    });
  return {
    loaded: of(() => true) === true,
    runs: of((timeline) => timeline.runs.length) ?? 0,
    totalRuns: of((timeline) => timeline.totalRuns) ?? 0,
    hasMore: of((timeline) => timeline.hasMore) === true,
    contextUsed: of((timeline) => timeline.contextUsed),
    contextSize: of((timeline) => timeline.contextSize),
    model: of((timeline) => timeline.runs.at(-1)?.model),
    effort: of((timeline) => timeline.runs.at(-1)?.effort),
    liveRun: of((timeline) => timeline.runs.findLast(isLive)?.run),
    /** The run that waits out a usage limit, which holds the thread. */
    paused: of((timeline) => {
      const run = timeline.runs.find(isLive);
      return run?.state === "paused" ? run : undefined;
    }),
    branch: of(
      (timeline) => timeline.runs.findLast((run) => run.worktree !== undefined)?.worktree?.branch,
    ),
  };
};

export const ThreadView = ({ threadId }: { readonly threadId: string }) => {
  const thread = useStore(
    (state) =>
      state.threads.find((each) => each.id === threadId) ??
      state.archived?.find((each) => each.id === threadId),
  );
  const timeline = useOutline(threadId);
  const error = useStore((state) => state.timelineErrors[threadId]);
  // Not in the lists yet, or one just started that they were read before.
  const isComing = useStore(
    (state) =>
      !state.threadsLoaded ||
      state.archived === undefined ||
      (state.outgoing[threadId] ?? []).length > 0,
  );
  const projects = useStore((state) => state.projects);
  const sidebar = useStore((state) => state.sidebar);
  const inspector = useStore((state) => state.inspector);
  const project = projects.find((each) => each.id === thread?.project);
  const { root, worktree } = workspaceOf(thread);
  const contextUsed = timeline.contextUsed ?? thread?.contextUsed;
  const contextSize = timeline.contextSize ?? thread?.contextSize;
  const { liveRun, paused, branch } = timeline;
  const running = liveRun !== undefined;
  const [settings, update] = useComposerSettings(
    `thread.${threadId}`,
    timeline.model === undefined
      ? {}
      : { model: selectionOf(keyOf(timeline.model), timeline.effort, timeline.model) },
  );
  const { confirm, element } = useConfirm();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void loadTimeline(threadId);
  }, [threadId]);

  /** A message of one's own is read from the end, wherever one was. */
  const toEnd = () => {
    const element = scroller.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  };

  if (thread === undefined) {
    return (
      <div className="conversation">
        <div className={`header drag${sidebar ? "" : " collapsed-sidebar"}`} />
        <div className="inspector-empty">
          {isComing ? <Working>Loading</Working> : "This thread is not here any more."}
        </div>
      </div>
    );
  }

  /** Whether it was sent, with `then` once it was. */
  const send = async (
    message: string,
    sendSettings: SendSettings,
    attachments: ReadonlyArray<{ id: string }>,
    then: () => void,
  ) => {
    try {
      await sendMessage(threadId, message, sendSettings, attachments);
      then();
      return true;
    } catch (error_) {
      fail(error_);
      return false;
    }
  };

  /**
   * A message to a run that waits out a limit: on another model it goes on now, in that run's place,
   * and is told what the run had done; on the same one it waits with it.
   */
  const sendPaused = async (
    run: Timeline["runs"][number],
    message: string,
    attachments: ReadonlyArray<{ id: string }>,
    sendSettings: SendSettings,
  ) => {
    const { model } = sendSettings;
    if (model === undefined || run.model === undefined || keyOf(model) === keyOf(run.model)) {
      return send(message, sendSettings, attachments, () => {
        toEnd();
        toast("It is next, once the limit resets");
      });
    }
    // Cancelling a run cancels what it started.
    const working = getState().threads.filter(
      ({ origin, status }) =>
        origin.kind === "agent" && origin.parentRun === run.run && !ENDED.has(status),
    ).length;
    if (
      working > 0 &&
      !(await confirm(
        "Go on with another model?",
        `It takes the place of the paused turn, which also stops ${plural(working, "thread")} that turn started.`,
        "Go on",
      ))
    ) {
      return false;
    }
    // Sent first: were the cancel to fail, the message still waits its turn.
    return send(message, sendSettings, attachments, () => {
      toEnd();
      void api.cancel(run.run).catch(fail);
    });
  };

  const stop = () => {
    if (liveRun === undefined) {
      return;
    }
    void api
      .interrupt(liveRun)
      .then(async (answer) => {
        if (!answer.interrupted) {
          await api.cancel(liveRun);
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
                // They open on the machine that has the files, where nobody may be looking.
                ...(machine === undefined
                  ? [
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
                      { separator: true as const },
                    ]
                  : []),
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
                  disabled: running || timeline.runs === 0,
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
      <Conversation
        viewportRef={scroller}
        className="flex-1 cursor-auto select-text"
        contentClassName="mx-auto max-w-[760px] gap-10 px-7 pt-3.5 pb-7"
      >
        {timeline.hasMore ? (
          <div className="load-older">
            <button
              type="button"
              className="button ghost small"
              onClick={() => void loadOlder(threadId).catch(fail)}
            >
              Show {timeline.totalRuns - timeline.runs} earlier
            </button>
          </div>
        ) : null}
        {thread.forkedFrom === undefined ? null : (
          <TimelineDivider>
            Forked from
            <button
              type="button"
              className="button ghost small"
              onClick={() => go({ kind: "thread", thread: thread.forkedFrom?.thread ?? "" })}
            >
              the original thread
            </button>
          </TimelineDivider>
        )}
        {error === undefined ? null : <Notice tone="problem" title={error} />}
        {!timeline.loaded && error === undefined ? <Working>Loading</Working> : null}
        {timeline.loaded ? <Transcript root={root} thread={threadId} /> : null}
      </Conversation>
      <div className="composer-wrap">
        <Composer
          draftKey={`thread.${threadId}`}
          settings={settings}
          onSettings={update}
          project={thread.project}
          root={root}
          running={running}
          placeholder={
            paused === undefined
              ? "Ask anything. @ files or threads"
              : "Pick another model and send to go on now"
          }
          autoFocus
          meter={
            contextUsed === undefined || contextSize === undefined ? undefined : (
              <ContextMeter used={contextUsed} limit={contextSize} />
            )
          }
          onSend={(message, attachments, sendSettings) =>
            paused === undefined
              ? send(message, sendSettings, attachments, toEnd)
              : sendPaused(paused, message, attachments, sendSettings)
          }
          steers={paused === undefined}
          onSteer={async (message, attachments) => {
            if (liveRun === undefined) {
              return false;
            }
            try {
              const answer = await api.steer(liveRun, message, crypto.randomUUID(), attachments);
              if (answer.outcome === "queued") {
                toast("It could not take it now, so it is the next message");
              } else if (answer.outcome === "cancelled") {
                toast("The run ended before it could take it", "error");
                return false;
              }
              toEnd();
              return true;
            } catch (error_) {
              fail(error_);
              return false;
            }
          }}
          onQueue={(message, attachments, sendSettings) =>
            send(message, sendSettings, attachments, () =>
              toast("Queued after the run in progress"),
            )
          }
          onStop={stop}
        />
      </div>
      {element}
    </div>
  );
};
