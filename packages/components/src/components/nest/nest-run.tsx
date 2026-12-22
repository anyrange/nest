"use client";

// A run of Nest's as a chat shows it. Give it a `TimelineRun` of `nest.threads.timeline()`, kept
// current from the event feed with `applyEvent`, and it draws the rest with this registry's parts.
import {
  Decision,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
} from "@anyrange/nest/schemas";
import type {
  RequestAnswer,
  TimelineItem,
  TimelineRequest,
  TimelineRun,
  TimelineSubagent,
  TimelineToolCall,
} from "@anyrange/nest/schemas";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { ComponentProps, ReactNode } from "react";

import { Activity } from "@/components/nest/activity";
import type { ActivityCall } from "@/components/nest/activity";
import { Approval, ApprovalOutcome } from "@/components/nest/approval";
import { CopyButton } from "@/components/nest/copy-button";
import { DataView } from "@/components/nest/data-view";
import { DiffStat, EditDiff } from "@/components/nest/diff";
import { Markdown } from "@/components/nest/markdown";
import { UserMessage } from "@/components/nest/message";
import { Notice } from "@/components/nest/notice";
import { Plan, ProposedPlan } from "@/components/nest/plan";
import { Question, QuestionOutcome } from "@/components/nest/question";
import { Reasoning } from "@/components/nest/reasoning";
import { RunFooter } from "@/components/nest/run-footer";
import { SubagentRow } from "@/components/nest/subagent";
import { Terminal } from "@/components/nest/terminal";
import { Checkpoint, ContextCompacted, TimelineDivider } from "@/components/nest/timeline-divider";
import { ToolCall } from "@/components/nest/tool-call";
import { Working } from "@/components/nest/working";
import { countLines, diffTexts } from "@/lib/patch";
import { cn } from "@/lib/utils";

const isPermission = Schema.is(PermissionRequest);
const isQuestion = Schema.is(QuestionRequest);
const isDecision = Schema.is(Decision);
const isAnswer = Schema.is(QuestionAnswer);

export interface NestRunHandlers {
  /** Answers a request, by its id: `nest.requests.answer`. */
  readonly onAnswer?:
    | ((request: string, answer: RequestAnswer) => void | Promise<void>)
    | undefined;
  readonly onSelectSubagent?: ((subagent: TimelineSubagent) => void) | undefined;
  readonly onRestore?: ((checkpoint: string) => void) | undefined;
}

const time = (at: string) => new Date(at).getTime();

const lasted = (from: string, to: string | undefined): number | undefined =>
  to === undefined ? undefined : time(to) - time(from);

const field = (value: unknown, name: string): string | undefined => {
  if (!Predicate.hasProperty(value, name)) {
    return undefined;
  }
  const found = value[name];
  return typeof found === "string" ? found : undefined;
};

const VERBS: Readonly<Record<string, string>> = {
  read: "Read",
  edit: "Edited",
  delete: "Deleted",
  move: "Moved",
  search: "Searched for",
  execute: "Ran",
  fetch: "Fetched",
};

/** What a call was done to, from what its harness said of it. */
const targetOf = (tool: TimelineToolCall): string | undefined => {
  switch (tool.kind) {
    case "execute":
      return field(tool.input, "command") ?? tool.title;
    case "search":
      return field(tool.input, "pattern") ?? field(tool.input, "query") ?? tool.title;
    case "fetch":
      return field(tool.input, "url") ?? tool.title;
    default:
      return tool.locations?.[0]?.path ?? tool.diffs?.[0]?.path;
  }
};

const outputText = (tool: TimelineToolCall): string => {
  const { output, outputStream, content } = tool;
  if (typeof output === "string") {
    return output;
  }
  const texts = content?.flatMap((block) => (block.type === "text" ? [block.text] : [])) ?? [];
  return texts.length > 0 ? texts.join("\n") : (outputStream ?? "");
};

function ToolBody({ tool }: { readonly tool: TimelineToolCall }): ReactNode {
  if (tool.diffs !== undefined && tool.diffs.length > 0) {
    return tool.diffs.map((diff) => (
      <EditDiff
        key={diff.path}
        path={diff.path}
        before={diff.oldText ?? ""}
        after={diff.newText ?? ""}
      />
    ));
  }
  const text = outputText(tool);
  if (tool.kind === "execute") {
    return <Terminal command={targetOf(tool)} output={text} running={tool.status === "running"} />;
  }
  return (
    <>
      {tool.input === undefined ? null : <DataView label="Input" value={tool.input} />}
      {text === "" ? (
        tool.output === undefined ? null : (
          <DataView label="Output" value={tool.output} />
        )
      ) : (
        <Terminal output={text} />
      )}
    </>
  );
}

function Tool({ tool }: { readonly tool: TimelineToolCall }) {
  const target = targetOf(tool);
  // A call with nothing to name keeps the title its harness gave it.
  const verb = target === undefined ? undefined : VERBS[tool.kind];
  const changed = tool.diffs?.map((diff) => countLines(diffTexts(diff.oldText, diff.newText)));
  const empty =
    tool.input === undefined &&
    tool.output === undefined &&
    tool.outputStream === undefined &&
    (tool.diffs ?? []).length === 0 &&
    (tool.content ?? []).length === 0;
  return (
    <ToolCall
      kind={tool.kind}
      title={verb ?? tool.title}
      target={verb === undefined ? undefined : target}
      status={tool.status}
      durationMs={lasted(tool.startedAt, tool.completedAt)}
      meta={
        changed === undefined || changed.length === 0 ? undefined : (
          <DiffStat
            additions={changed.reduce((sum, each) => sum + each.additions, 0)}
            deletions={changed.reduce((sum, each) => sum + each.deletions, 0)}
          />
        )
      }
    >
      {empty ? null : <ToolBody tool={tool} />}
    </ToolCall>
  );
}

function Request({
  request,
  onAnswer,
}: {
  readonly request: TimelineRequest;
  readonly onAnswer: NestRunHandlers["onAnswer"];
}) {
  const { id, status, payload, response, resolvedBy } = request;
  if (isPermission(payload)) {
    if (status !== "open") {
      const outcome = isDecision(response) ? response.outcome : "cancelled";
      return <ApprovalOutcome outcome={outcome} title={payload.title} by={resolvedBy} />;
    }
    const command = field(payload.input, "command");
    return (
      <Approval
        title={command === undefined ? payload.title : "Run a command"}
        allowAlways={payload.allowAlways ? "this for the session" : undefined}
        onDecide={(outcome) => onAnswer?.(id, { outcome })}
      >
        {command === undefined ? (
          payload.input === undefined ? null : (
            <DataView label="Input" value={payload.input} />
          )
        ) : (
          <Terminal command={command} />
        )}
      </Approval>
    );
  }
  if (!isQuestion(payload)) {
    return null;
  }
  if (status === "open") {
    return (
      <Question
        title={payload.title}
        questions={payload.questions}
        onAnswer={(answers) => onAnswer?.(id, { answers })}
        onSkip={() => onAnswer?.(id, { answers: {}, cancelled: true })}
      />
    );
  }
  const answers = isAnswer(response) && response.cancelled !== true ? response.answers : {};
  return payload.questions.map((question) => {
    const given = [answers[question.id] ?? []].flat();
    const labels = given.map(
      (answer) => question.options?.find((option) => option.id === answer)?.label ?? answer,
    );
    return (
      <QuestionOutcome
        key={question.id}
        prompt={question.prompt}
        answer={labels.length === 0 ? undefined : labels.join(", ")}
      />
    );
  });
}

type Work = Extract<TimelineItem, { readonly kind: "tool" | "reasoning" }>;
type Block =
  | { readonly kind: "work"; readonly items: ReadonlyArray<Work> }
  | { readonly kind: "item"; readonly item: Exclude<TimelineItem, Work> };

const isWork = (item: TimelineItem): item is Work =>
  item.kind === "tool" || item.kind === "reasoning";

/** The items with each stretch of thought and tool calls as one. */
const blocksOf = (items: ReadonlyArray<TimelineItem>): ReadonlyArray<Block> => {
  const blocks: Array<Block> = [];
  for (const item of items) {
    const last = blocks.at(-1);
    if (!isWork(item)) {
      blocks.push({ kind: "item", item });
    } else if (last?.kind === "work") {
      blocks[blocks.length - 1] = { kind: "work", items: [...last.items, item] };
    } else {
      blocks.push({ kind: "work", items: [item] });
    }
  }
  return blocks;
};

const callOf = (tool: TimelineToolCall): ActivityCall => ({
  kind: tool.kind,
  target: targetOf(tool),
  status: tool.status,
});

function WorkItem({ item, live }: { readonly item: Work; readonly live: boolean }) {
  return item.kind === "tool" ? (
    <Tool tool={item.tool} />
  ) : (
    <Reasoning text={item.reasoning.text} live={live && !item.reasoning.completed} />
  );
}

function WorkBlock({
  items,
  live,
}: {
  readonly items: ReadonlyArray<Work>;
  readonly live: boolean;
}) {
  const calls = items.flatMap((item) => (item.kind === "tool" ? [item.tool] : []));
  const rows = items.map((item, index) => <WorkItem key={index} item={item} live={live} />);
  // One thing is shorter than a line that says there was one thing.
  if (items.length === 1 || calls.length === 0) {
    // A call has room at its sides for its hover: without a group it lines up with the text.
    return <div className="-mx-1.5 flex min-w-0 flex-col">{rows}</div>;
  }
  const first = calls[0];
  const ends = calls.map((call) => call.completedAt ?? call.startedAt);
  return (
    <Activity
      calls={calls.map(callOf)}
      live={live}
      defaultOpen={live}
      durationMs={live || first === undefined ? undefined : lasted(first.startedAt, ends.at(-1))}
    >
      {rows}
    </Activity>
  );
}

function Item({
  item,
  live,
  handlers,
}: {
  readonly item: Exclude<TimelineItem, Work>;
  readonly live: boolean;
  readonly handlers: NestRunHandlers;
}): ReactNode {
  switch (item.kind) {
    case "message":
      return <Markdown streaming={live && !item.message.completed}>{item.message.text}</Markdown>;
    case "plan":
      return item.plan.markdown === undefined ? (
        <Plan steps={item.plan.steps ?? []} live={live} />
      ) : (
        <ProposedPlan>
          <Markdown>{item.plan.markdown}</Markdown>
        </ProposedPlan>
      );
    case "request":
      return <Request request={item.request} onAnswer={handlers.onAnswer} />;
    case "subagent": {
      const { subagent } = item;
      const { onSelectSubagent } = handlers;
      const last = subagent.items.findLast(
        (each) => each.kind === "tool" || each.kind === "message",
      );
      return (
        <SubagentRow
          agent={{
            id: subagent.id,
            title: subagent.title ?? subagent.description ?? "Subagent",
            status:
              subagent.error !== undefined
                ? "failed"
                : subagent.state === "running" && live
                  ? "running"
                  : "done",
            latest:
              last?.kind === "tool"
                ? last.tool.title
                : last?.kind === "message"
                  ? last.message.text
                  : undefined,
          }}
          onSelect={onSelectSubagent === undefined ? undefined : () => onSelectSubagent(subagent)}
        />
      );
    }
    case "steer":
      return <UserMessage steered>{item.steer.text}</UserMessage>;
    case "compaction":
      return <ContextCompacted />;
    case "handoff":
      return <TimelineDivider>The new model was told what came before</TimelineDivider>;
    case "problem":
      return (
        <Notice tone="warning" title={item.problem.problem}>
          {item.problem.details}
        </Notice>
      );
    case "checkpoint": {
      const { onRestore } = handlers;
      // The files before a turn are what a restore is for; those after are the next one's before.
      return item.checkpoint.phase === "after" || onRestore === undefined ? null : (
        <Checkpoint>
          <button
            type="button"
            onClick={() => onRestore(item.checkpoint.checkpoint)}
            className="rounded-sm underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            Restore
          </button>
        </Checkpoint>
      );
    }
    default:
      return null;
  }
}

const LIVE: Readonly<Record<string, string>> = {
  queued: "Queued",
  running: "Working",
  waiting_children: "Waiting for its agents",
  paused: "Waiting for the limit to reset",
};

const errorText = (error: unknown): string | undefined =>
  typeof error === "string" ? error : field(error, "message");

/** The items of a run, or of a subagent. */
export function NestTimeline({
  items,
  live = false,
  handlers = {},
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  items: ReadonlyArray<TimelineItem>;
  live?: boolean | undefined;
  handlers?: NestRunHandlers | undefined;
}) {
  const blocks = blocksOf(items);
  return (
    <div
      data-slot="nest-timeline"
      className={cn("flex min-w-0 flex-col gap-3.5", className)}
      {...props}
    >
      {/* Items keep their place in a run, so a block's place is its key. */}
      {blocks.map((block, index) =>
        block.kind === "work" ? (
          <WorkBlock key={index} items={block.items} live={live && index === blocks.length - 1} />
        ) : (
          <Item key={index} item={block.item} live={live} handlers={handlers} />
        ),
      )}
    </div>
  );
}

export function NestRun({
  run,
  modelName,
  handlers,
  children,
  className,
  ...props
}: ComponentProps<"article"> & {
  run: TimelineRun;
  /** What its model is called; its id without one. */
  modelName?: string | undefined;
  handlers?: NestRunHandlers | undefined;
  /** More actions for the row under it: fork, roll back. */
  children?: ReactNode;
}) {
  const working = LIVE[run.state];
  const asked = run.items.some((item) => item.kind === "request" && item.request.status === "open");
  const error = errorText(run.error);
  const model = run.model ?? run.agent;
  return (
    <article
      data-slot="nest-run"
      data-state={run.state}
      className={cn("flex min-w-0 flex-col gap-5", className)}
      {...props}
    >
      <UserMessage>{run.prompt}</UserMessage>
      <NestTimeline items={run.items} live={run.state === "running"} handlers={handlers} />
      {run.state === "failed" ? (
        <Notice tone="problem" title="The run failed">
          {error}
        </Notice>
      ) : null}
      {working === undefined ? (
        <RunFooter
          model={{ id: model, name: modelName ?? model.slice(model.indexOf("/") + 1) }}
          effort={run.effort}
          durationMs={lasted(run.createdAt, run.completedAt)}
          tokens={run.usage?.totalTokens}
          cost={run.usage?.cost?.amount}
        >
          {run.text === undefined ? null : <CopyButton text={run.text} />}
          {children}
        </RunFooter>
      ) : asked ? null : (
        <Working since={run.createdAt}>{working}</Working>
      )}
    </article>
  );
}
