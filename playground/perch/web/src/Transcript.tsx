// A thread as a chat shows it: each of its runs with `Run`, and what only Perch has
// around it (the thread that sent the message, the threads the run started, fork and roll back).
import { GitForkIcon, RotateCcwIcon } from "lucide-react";
import { memo, startTransition, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { TimelineRun } from "nest/schemas";

import { ComposerButton } from "@/components/nestcn/composer";
import { Markdown } from "@/components/nestcn/markdown";
import { ThreadMessage, UserMessage } from "@/components/nestcn/message";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { SubagentGroup } from "@/components/nestcn/subagent";
import { Working } from "@/components/nestcn/working";
import { cn } from "@/lib/utils";

import { forkThread, rollbackThread } from "./actions.ts";
import { attachedOf, Attachments } from "./Attachments.tsx";
import { api } from "./lib/api.ts";
import type { ThreadInfo } from "./lib/api.ts";
import { openTarget } from "./lib/attachments.ts";
import { modelLabel, rowStatus, statusWords } from "./lib/model.ts";
import { fail, go, useStore } from "./lib/store.ts";
import type { Outgoing } from "./lib/store.ts";
import { useConfirm } from "./ui.tsx";
import { Run } from "./Run.tsx";
import type { RunHandlers } from "./Run.tsx";

type Run = typeof TimelineRun.Type;

export const runIsLive = (run: Run) =>
  run.state === "running" ||
  run.state === "queued" ||
  run.state === "waiting_children" ||
  run.state === "waiting" ||
  run.state === "paused";

const BEHIND = "Queued after the current turn";

const handlers: RunHandlers = {
  onAnswer: async (request, answer) => {
    try {
      await api.answer(request, answer);
    } catch (error) {
      fail(error);
      // The card asks again.
      throw error;
    }
  },
};

const statusOf = (thread: ThreadInfo): AgentStatus => {
  switch (rowStatus(thread, true)) {
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "failed":
      return "failed";
    default:
      return "done";
  }
};

/** Threads a run started, under its reply: Nest's child runs, by their thread. */
const ChildThreads = ({ run }: { readonly run: string }) => {
  // It renders again when the list does, and not the run it is in.
  const threads = useStore((state) => state.threads);
  const children = threads
    .filter((thread) => thread.origin.kind === "agent" && thread.origin.parentRun === run)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  return children.length === 0 ? null : (
    <SubagentGroup
      title={children.length === 1 ? "1 thread started" : `${children.length} threads started`}
      agents={children.map((thread) => ({
        id: thread.id,
        title: thread.title,
        status: statusOf(thread),
        latest: rowStatus(thread, true) === "running" ? statusWords[thread.status] : undefined,
        startedAt: thread.createdAt,
      }))}
      onSelect={({ id }) => go({ kind: "thread", thread: id })}
    />
  );
};

const RunView = memo(function RunView({
  run,
  previous,
  root,
  modelName,
  thread,
  last,
  from,
  behind,
}: {
  readonly run: Run;
  /** The run before it on the thread, for what changed between them. */
  readonly previous: Run | undefined;
  readonly root: string | undefined;
  readonly modelName: (id: string) => string;
  readonly thread: string;
  readonly last: boolean;
  /** The thread whose agent sent this run's message: shown as where it came from, not as a bubble. */
  readonly from: ThreadInfo | undefined;
  /** An earlier run of the thread is still working, so this one waits its turn. */
  readonly behind: boolean;
}) {
  const { confirm, element } = useConfirm();
  const attached = useMemo(
    () =>
      (run.attachments ?? []).map((each, index) =>
        attachedOf(String(index), openTarget(each, api.attachmentUrl)),
      ),
    [run.attachments],
  );
  const files = <Attachments attached={attached} className="justify-end" />;
  const message: ReactNode =
    from === undefined ? (
      <UserMessage attachments={files}>{run.prompt}</UserMessage>
    ) : (
      <>
        {files}
        <ThreadMessage
          from={
            <button type="button" onClick={() => go({ kind: "thread", thread: from.id })}>
              {from.title}
            </button>
          }
          text={run.prompt}
        >
          <Markdown className="whitespace-normal">{run.prompt}</Markdown>
        </ThreadMessage>
      </>
    );
  return (
    <>
      <Run
        run={run}
        previous={previous}
        root={root}
        modelName={modelName}
        message={message}
        status={behind && run.state === "queued" ? BEHIND : undefined}
        under={<ChildThreads run={run.run} />}
        handlers={handlers}
        className={cn(
          "relative gap-4",
          // Only the last run's small print stands. An earlier one's shows when it is pointed at,
          // in the space between two runs, so it holds no room of its own.
          !last &&
            "[&>[data-slot=run-footer]]:absolute [&>[data-slot=run-footer]]:inset-x-0 [&>[data-slot=run-footer]]:top-full [&>[data-slot=run-footer]]:h-8 [&>[data-slot=run-footer]]:flex-nowrap [&>[data-slot=run-footer]]:pt-2 [&>[data-slot=run-footer]]:whitespace-nowrap [&>[data-slot=run-footer]]:opacity-0 [&>[data-slot=run-footer]]:transition-opacity [&:is(:hover,:focus-within)>[data-slot=run-footer]]:opacity-100",
        )}
      >
        <ComposerButton
          className="size-6 min-w-6 rounded-md px-0 [&_svg]:size-3.5"
          title="Fork from here"
          onClick={() => void forkThread(thread, run.run)}
        >
          <GitForkIcon />
        </ComposerButton>
        {last ? null : (
          <ComposerButton
            className="size-6 min-w-6 rounded-md px-0 [&_svg]:size-3.5"
            title="Roll back to here"
            onClick={() =>
              void confirm(
                "Roll back to here?",
                "The runs after this one leave the conversation, and the files go back to how they were after it. The checkpoints keep what is discarded.",
                "Roll back",
              ).then((yes) => (yes ? rollbackThread(thread, run.run) : undefined))
            }
          >
            <RotateCcwIcon />
          </ComposerButton>
        )}
      </Run>
      {element}
    </>
  );
});

/** A message sent and not yet in the timeline: its bubble, and the turn's working row. */
const OutgoingView = ({
  message,
  behind,
}: {
  readonly message: Outgoing;
  readonly behind: boolean;
}) => (
  <div className="flex min-w-0 flex-col gap-4">
    <UserMessage
      note={
        message.attachments === 0
          ? undefined
          : message.attachments === 1
            ? "1 attachment"
            : `${message.attachments} attachments`
      }
    >
      {message.text}
    </UserMessage>
    <Working since={message.at}>{behind ? BEHIND : "Working"}</Working>
  </div>
);

const NO_OUTGOING: ReadonlyArray<Outgoing> = [];
const NO_RUNS: ReadonlyArray<Run> = [];

/** The runs drawn as a thread opens, then with each step after it: its end is seen first. */
const FIRST = 3;
const MORE = 6;

export const Transcript = ({
  root,
  thread,
  parent,
}: {
  readonly root: string | undefined;
  readonly thread: string;
  /** The thread that started this one, when its first run is shown. */
  readonly parent?: ThreadInfo | undefined;
}) => {
  const runs = useStore((state) => state.timelines[thread]?.runs ?? NO_RUNS);
  const catalog = useStore((state) => state.catalog);
  const sent = useStore((state) => state.outgoing[thread] ?? NO_OUTGOING);
  const modelName = useMemo(() => (id: string) => modelLabel(catalog, id), [catalog]);
  const known = new Set(runs.map((run) => run.run));
  const pending = sent.filter((each) => each.run === undefined || !known.has(each.run));
  // The first run drawn, by its id: older ones come before it, newer ones after it.
  const [top, setTop] = useState(() => runs[Math.max(0, runs.length - FIRST)]?.run);
  const undrawn = Math.max(
    0,
    runs.findIndex((run) => run.run === top),
  );
  const above = runs[Math.max(0, undrawn - MORE)]?.run;
  useEffect(() => {
    if (undrawn > 0) {
      startTransition(() => setTop(above));
    }
  }, [undrawn, above]);
  const liveIndex = runs.findIndex((run) => runIsLive(run) && run.state !== "queued");
  return (
    <>
      {runs.map((run, index) =>
        index < undrawn ? null : (
          <RunView
            key={run.run}
            run={run}
            previous={runs[index - 1]}
            from={index === 0 ? parent : undefined}
            root={root}
            modelName={modelName}
            thread={thread}
            last={index === runs.length - 1 && pending.length === 0}
            behind={liveIndex !== -1 && liveIndex < index}
          />
        ),
      )}
      {pending.map((message, index) => (
        <OutgoingView key={message.key} message={message} behind={liveIndex !== -1 || index > 0} />
      ))}
    </>
  );
};
