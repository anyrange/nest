// Other threads where a transcript names them: a row for each one a run started, where it started
// it, a row for when one ended, and a link in a reply.
import type { ModelSelection } from "nest";
import { QuestionRequest } from "nest/schemas";
import type { TimelineRun } from "nest/schemas";
import * as Schema from "effect/Schema";
import { memo, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { Markdown } from "@/components/nestcn/markdown";
import type { RenderLink } from "@/components/nestcn/markdown";
import { ThreadMessage } from "@/components/nestcn/message";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { SubagentOutcome, SubagentRow } from "@/components/nestcn/subagent";
import { ThreadLink } from "@/components/nestcn/thread-link";

import { api } from "./lib/api.ts";
import type { RunInfo, ThreadInfo, Timeline } from "./lib/api.ts";
import { keyOf, modelLabel, rowStatus, statusWords } from "./lib/model.ts";
import { getState, go, loadTimeline, useStore } from "./lib/store.ts";
import type { State } from "./lib/store.ts";
import { toolWords } from "./Run.tsx";

type Children = NonNullable<TimelineRun["children"]>;
type Outcome = Children["settled"][number];

const NO_RUNS: ReadonlyArray<RunInfo> = [];

export const findThread = (state: State, id: string): ThreadInfo | undefined =>
  state.threads.find((thread) => thread.id === id) ??
  state.archived?.find((thread) => thread.id === id);

/** What a thread is called now, for a line that does not follow it. */
export const threadName = (id: string): string | undefined => findThread(getState(), id)?.title;

const open = (thread: string) => go({ kind: "thread", thread });

/** The last read of each thread's runs, for the rows and links that name the same one. */
const reads = new Map<string, { readonly of: string; readonly runs: Promise<typeof NO_RUNS> }>();

const readRuns = (thread: string, of: string) => {
  const known = reads.get(thread);
  if (known?.of === of) {
    return known.runs;
  }
  const read = { of, runs: api.runs(thread) };
  reads.set(thread, read);
  // One that failed is not kept: the next to ask reads again.
  read.runs.catch(() => {
    if (reads.get(thread) === read) {
      reads.delete(thread);
    }
  });
  return read.runs;
};

/** A thread's runs, newest first, read again as it goes on: they have its models and answers. */
const useRuns = (thread: ThreadInfo | undefined): ReadonlyArray<RunInfo> => {
  const id = thread?.id;
  const now = `${thread?.status} ${thread?.lastRun}`;
  const [runs, setRuns] = useState(NO_RUNS);
  useEffect(() => {
    if (id === undefined) {
      return;
    }
    let isLast = true;
    void readRuns(id, now).then(
      (read) => (isLast ? setRuns(read) : undefined),
      // Its title and its status are there without them.
      () => {},
    );
    return () => {
      isLast = false;
    };
  }, [id, now]);
  return runs;
};

const modelOf = (run: RunInfo | undefined): ModelSelection | undefined =>
  run?.model ?? run?.models[0];

const ENDED: Readonly<Partial<Record<RunInfo["state"], AgentStatus>>> = {
  succeeded: "done",
  failed: "failed",
  interrupted: "failed",
  cancelled: "stopped",
};

const statusOf = (thread: ThreadInfo): AgentStatus => {
  const status = rowStatus(thread, true);
  return status === "unread" || status === "idle" ? "done" : status;
};

const messageOf = (error: unknown): string | undefined => {
  if (typeof error === "string") {
    return error;
  }
  return typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : undefined;
};

/** The first line of an answer, without the marks of its Markdown. */
const firstLine = (text: string | undefined): string | undefined =>
  text
    ?.split("\n")
    .map((line) =>
      line
        .replace(/^(?:[#>\s]|[-*]\s)+/, "")
        .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replaceAll(/\*+|`/g, ""),
    )
    .find((line) => line !== "");

/** The last thing a thread at work said or did. */
const doing = (timeline: Timeline | undefined): string | undefined => {
  const item = timeline?.runs
    .at(-1)
    ?.items.findLast(
      (each) => each.kind === "tool" || (each.kind === "message" && each.message.text !== ""),
    );
  return item?.kind === "tool"
    ? toolWords(item.tool)
    : item?.kind === "message"
      ? firstLine(item.message.text.trim().split("\n").at(-1))
      : undefined;
};

/** A thread a run started: what it is doing, then what it answered that run. */
const StartedThread = memo(function StartedThread({
  id,
  run,
}: {
  readonly id: string;
  readonly run: string;
}) {
  const thread = useStore((state) => findThread(state, id));
  const catalog = useStore((state) => state.catalog);
  const latest = useStore((state) => doing(state.timelines[id]));
  const child = useRuns(thread).find((each) => each.parentRun === run);
  // What the person asked of it since is not what it was started for.
  const ended = child === undefined ? undefined : ENDED[child.state];
  const status = ended ?? (thread === undefined ? "stopped" : statusOf(thread));
  const live = status === "running";
  useEffect(() => {
    if (live) {
      void loadTimeline(id);
    }
  }, [id, live]);
  if (thread === undefined) {
    return null;
  }
  const model = modelOf(child);
  const said =
    ended !== undefined
      ? (messageOf(child?.error) ?? firstLine(child?.text))
      : status === "waiting" || thread.status === "paused" || thread.status === "waiting_children"
        ? statusWords[thread.status]
        : live
          ? latest
          : undefined;
  return (
    <SubagentRow
      agent={{
        id,
        title: thread.title,
        model: model === undefined ? undefined : keyOf(model),
        status,
        latest: said ?? (model === undefined ? undefined : modelLabel(catalog, model)),
        startedAt: child?.startedAt ?? thread.createdAt,
        durationMs:
          child?.endedAt === undefined
            ? undefined
            : Date.parse(child.endedAt) - Date.parse(child.startedAt ?? child.createdAt),
      }}
      onSelect={() => open(id)}
    />
  );
});

export const StartedThreads = ({
  run,
  ids,
}: {
  readonly run: string;
  readonly ids: ReadonlyArray<string>;
}) => (
  <div className="-mx-2 flex min-w-0 flex-col">
    {ids.map((id) => (
      <StartedThread key={id} id={id} run={run} />
    ))}
  </div>
);

const EndedThread = ({ outcome, at }: { readonly outcome: Outcome; readonly at: string }) => {
  const thread = useStore((state) => findThread(state, outcome.thread));
  const run = useRuns(thread).find((each) => each.id === outcome.run);
  const model = modelOf(run);
  const output = outcome.output === undefined ? undefined : JSON.stringify(outcome.output, null, 2);
  const text = messageOf(outcome.error) ?? (outcome.text === "" ? undefined : outcome.text);
  return (
    <SubagentOutcome
      agent={{
        id: outcome.thread,
        title: thread?.title ?? outcome.title ?? "A thread",
        model: model === undefined ? undefined : keyOf(model),
        status: ENDED[outcome.state] ?? "done",
        latest: firstLine(text ?? output),
      }}
      endedAt={run?.endedAt ?? at}
      onSelect={thread === undefined ? undefined : () => open(outcome.thread)}
    >
      {text !== undefined ? (
        <Markdown renderLink={threadLink}>{text}</Markdown>
      ) : output === undefined ? undefined : (
        <Markdown>{`\`\`\`json\n${output}\n\`\`\``}</Markdown>
      )}
    </SubagentOutcome>
  );
};

const isQuestion = Schema.is(QuestionRequest);

const AskingThread = ({ id, asked }: { readonly id: string; readonly asked: unknown }) => {
  const title = useStore((state) => findThread(state, id)?.title);
  return (
    <ThreadMessage
      from={
        <button type="button" onClick={() => open(id)}>
          {title ?? "A thread"}
        </button>
      }
      text={
        isQuestion(asked)
          ? asked.questions.map(({ prompt }) => prompt).join("\n")
          : "Has a question"
      }
    />
  );
};

/** What a run was told of the threads its own thread started. */
export const ToldOfThreads = ({
  told,
  at,
}: {
  readonly told: Children;
  /** When it was told: a thread that is gone has no other time. */
  readonly at: string;
}) => (
  <div className="flex min-w-0 flex-col gap-2">
    {told.settled.length === 0 ? null : (
      <div className="-mx-2 flex min-w-0 flex-col">
        {told.settled.map((outcome) => (
          <EndedThread key={outcome.run} outcome={outcome} at={at} />
        ))}
      </div>
    )}
    {told.asking?.map(({ request, thread, asked }) => (
      <AskingThread key={request} id={thread} asked={asked} />
    ))}
  </div>
);

const NamedThread = ({ id, children }: { readonly id: string; readonly children: ReactNode }) => {
  const thread = useStore((state) => findThread(state, id));
  const model = modelOf(useRuns(thread)[0]);
  return thread === undefined ? (
    children
  ) : (
    <ThreadLink
      agent={model === undefined ? undefined : keyOf(model)}
      title={thread.title}
      onPress={() => open(id)}
    >
      {children}
    </ThreadLink>
  );
};

/** `[title](#thr_…)`, as the preset asks a model to name a thread. */
export const threadLink: RenderLink = ({ href, children }) =>
  /^#thr_[\w-]+$/.test(href) ? <NamedThread id={href.slice(1)}>{children}</NamedThread> : undefined;
