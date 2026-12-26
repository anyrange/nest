// A run of Nest's as a chat shows it: what maps the engine's record (`TimelineRun`, kept current
// with `applyEvent`) to nestcn's components, which know nothing of Nest. An item an event did not
// touch is the same object as before, so what draws one is memoized by it: a delta renders one.
import { Decision, PermissionRequest, QuestionAnswer, QuestionRequest } from "nest/schemas";
import type { ModelSelection } from "nest";
import type {
  RequestAnswer,
  TimelineItem,
  TimelineRequest,
  TimelineRun,
  TimelineToolCall,
} from "nest/schemas";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { createContext, Fragment, memo, useContext, useMemo } from "react";
import type { ReactNode } from "react";

import { Activity } from "@/components/nestcn/activity";
import type { ActivityCall } from "@/components/nestcn/activity";
import { Approval, ApprovalOutcome } from "@/components/nestcn/approval";
import { CopyButton } from "@/components/nestcn/copy-button";
import { DataView } from "@/components/nestcn/data-view";
import { DiffStat, EditDiff } from "@/components/nestcn/diff";
import { Markdown } from "@/components/nestcn/markdown";
import type { RenderLink } from "@/components/nestcn/markdown";
import { UserMessage } from "@/components/nestcn/message";
import { LimitPause, Notice } from "@/components/nestcn/notice";
import { Plan, ProposedPlan } from "@/components/nestcn/plan";
import { Question, QuestionOutcome } from "@/components/nestcn/question";
import { Reasoning } from "@/components/nestcn/reasoning";
import { RunFooter } from "@/components/nestcn/run-footer";
import { Step, Steps } from "@/components/nestcn/steps";
import { SubagentRow } from "@/components/nestcn/subagent";
import { Terminal } from "@/components/nestcn/terminal";
import {
  ContextCompacted,
  ModelSwitch,
  TimelineDivider,
} from "@/components/nestcn/timeline-divider";
import { ToolCall } from "@/components/nestcn/tool-call";
import { Button } from "@/components/ui/button";
import { Working } from "@/components/nestcn/working";
import { basename } from "@/lib/agent-format";
import { countLines, diffTexts } from "@/lib/patch";
import { cn } from "@/lib/utils";

import { keyOf } from "./lib/model.ts";
import { startedBy, threadsAsked } from "./lib/started.ts";
import type { Started } from "./lib/started.ts";
import { WorkflowView } from "./Workflow.tsx";

const isPermission = Schema.is(PermissionRequest);
const isQuestion = Schema.is(QuestionRequest);
const isDecision = Schema.is(Decision);
const isAnswer = Schema.is(QuestionAnswer);

export interface RunHandlers {
  /** Answers a request, by its id: `nest.requests.answer`. */
  readonly onAnswer?:
    | ((request: string, answer: RequestAnswer) => void | Promise<void>)
    | undefined;
  /** Lets the person choose another model, for a run that waits out a limit. */
  readonly onOtherModel?: (() => void) | undefined;
  /** What a thread is called, by its id. */
  readonly threadName?: ((id: string) => string | undefined) | undefined;
  /** The rows of threads a run started, by the run's id and theirs. */
  readonly threads?: ((run: string, ids: ReadonlyArray<string>) => ReactNode) | undefined;
  /** Draws a link of a reply that goes to a thread. */
  readonly renderLink?: RenderLink | undefined;
}

interface RunContext {
  readonly live: boolean;
  /** Where the agent works: paths under it are written from it. */
  readonly root: string | undefined;
  readonly modelName: (model: ModelSelection) => string;
  readonly handlers: RunHandlers;
}

const RunContext = createContext<RunContext>({
  live: false,
  root: undefined,
  modelName: ({ model }) => model,
  handlers: {},
});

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

/** Nest's own tools, as what the agent did with them. */
const NEST_TOOLS: Readonly<Record<string, string>> = {
  capabilities: "Looked at the models",
  delegate: "Started a thread",
  thread_read: "Read a thread",
  thread_send: "Sent a message to a thread",
  thread_cancel: "Stopped a thread",
  pending_request: "Looked at what a thread asks",
};

/** Those that are about one thread, before its title. */
const ABOUT_THREAD: Readonly<Record<string, string>> = {
  thread_read: "Read",
  thread_send: "Sent a message to",
  thread_cancel: "Stopped",
};

const nestTool = (title: string): string | undefined =>
  /^(?:mcp__nest__|nest[:_.]\s*)([a-z_]+)/.exec(title)?.[1];

/** The title a provider gave a call, with Nest's tools (`mcp__nest__delegate`) in words. */
const titleOf = (title: string): string => {
  const name = nestTool(title);
  return name === undefined ? title : (NEST_TOOLS[name] ?? name.replaceAll("_", " "));
};

const under = (root: string | undefined, path: string | undefined): string | undefined =>
  root !== undefined && path?.startsWith(`${root}/`) === true ? path.slice(root.length + 1) : path;

/** What a call was done to, from what its provider said of it. */
const targetOf = (tool: TimelineToolCall, root?: string): string | undefined => {
  switch (tool.kind) {
    case "execute":
      return field(tool.input, "command") ?? field(tool.input, "cmd") ?? tool.title;
    case "search":
      return field(tool.input, "pattern") ?? field(tool.input, "query") ?? tool.title;
    case "fetch":
      return field(tool.input, "url") ?? tool.title;
    default:
      return under(
        root,
        tool.locations?.[0]?.path ??
          tool.diffs?.[0]?.path ??
          field(tool.input, "file_path") ??
          field(tool.input, "path"),
      );
  }
};

/** A call in a few words: "Ran pnpm test", "Edited total.ts". */
export const toolWords = (tool: TimelineToolCall): string => {
  const target = targetOf(tool);
  const verb = target === undefined ? undefined : VERBS[tool.kind];
  return verb === undefined || target === undefined
    ? titleOf(tool.title)
    : `${verb} ${tool.kind === "execute" || tool.kind === "search" || tool.kind === "fetch" ? target : basename(target)}`;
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
  const { root } = useContext(RunContext);
  if (tool.diffs !== undefined && tool.diffs.length > 0) {
    return tool.diffs.map((diff) => (
      <EditDiff
        key={diff.path}
        path={under(root, diff.path) ?? diff.path}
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

const Tool = memo(function Tool({ tool }: { readonly tool: TimelineToolCall }) {
  const { root, handlers } = useContext(RunContext);
  const about = ABOUT_THREAD[nestTool(tool.title) ?? ""];
  const asked = about === undefined ? undefined : threadsAsked(tool)[0];
  const thread = asked === undefined ? undefined : handlers.threadName?.(asked);
  const target = thread ?? targetOf(tool, root);
  // A call with nothing to name keeps the title its provider gave it.
  const verb = thread !== undefined ? about : target === undefined ? undefined : VERBS[tool.kind];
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
      title={verb ?? titleOf(tool.title)}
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
});

function Request({ request }: { readonly request: TimelineRequest }) {
  const {
    root,
    handlers: { onAnswer },
  } = useContext(RunContext);
  const { id, status, payload, response, resolvedBy } = request;
  if (isPermission(payload)) {
    if (status !== "open") {
      const outcome = isDecision(response) ? response.outcome : "cancelled";
      // What was allowed is the tool call under it: only what did not happen needs saying.
      if (outcome === "allow_once" || outcome === "allow_always") {
        return null;
      }
      return <ApprovalOutcome outcome={outcome} title={payload.title} by={resolvedBy} />;
    }
    const command = field(payload.input, "command") ?? field(payload.input, "cmd");
    const file = under(root, field(payload.input, "file_path") ?? field(payload.input, "path"));
    return (
      <Approval
        title={command === undefined ? payload.title : "Run a command"}
        allowAlways={payload.allowAlways ? "this for the session" : undefined}
        onDecide={(outcome) => onAnswer?.(id, { outcome })}
      >
        {command === undefined ? (
          file === undefined ? (
            payload.input === undefined ? null : (
              <DataView label="Input" value={payload.input} />
            )
          ) : // Its title often names the file already.
          payload.title.includes(file) ? null : (
            <code className="font-mono text-[13px] break-all">{file}</code>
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
  | { readonly kind: "threads"; readonly ids: ReadonlyArray<string> }
  | { readonly kind: "item"; readonly item: Exclude<TimelineItem, Work> };

const isWork = (item: TimelineItem): item is Work =>
  item.kind === "tool" || item.kind === "reasoning";

/**
 * The items with each stretch of thought and tool calls as one, and the threads a call started in
 * its place.
 */
const blocksOf = (
  given: ReadonlyArray<TimelineItem>,
  { byCall }: Started,
): ReadonlyArray<Block> => {
  // A workflow says all that the call that launched it does.
  const launches = new Set(
    given.flatMap((item) => (item.kind === "workflow" ? [item.workflow.launch] : [])),
  );
  const items = given.filter((item) => item.kind !== "tool" || !launches.has(item.tool.id));
  const blocks: Array<Block> = [];
  let work: Array<Work> | undefined;
  let threads: Array<string> | undefined;
  for (const item of items) {
    const ids = item.kind === "tool" ? (byCall.get(item.tool.id) ?? []) : [];
    // A row says all that the call for its thread does. One that started several did more.
    if (ids.length !== 1) {
      threads = undefined;
    }
    if (ids.length === 1) {
      work = undefined;
    } else if (!isWork(item)) {
      blocks.push({ kind: "item", item });
      work = undefined;
    } else if (work === undefined) {
      work = [item];
      blocks.push({ kind: "work", items: work });
    } else {
      work.push(item);
    }
    if (ids.length > 0) {
      work = undefined;
      if (threads === undefined) {
        threads = [];
        blocks.push({ kind: "threads", ids: threads });
      }
      threads.push(...ids);
    }
  }
  return blocks;
};

const callOf = (tool: TimelineToolCall): ActivityCall => ({
  kind: tool.kind,
  target: targetOf(tool),
  status: tool.status,
});

const WorkItem = memo(function WorkItem({
  item,
  live,
}: {
  readonly item: Work;
  readonly live: boolean;
}) {
  return item.kind === "tool" ? (
    <Tool tool={item.tool} />
  ) : (
    <Reasoning text={item.reasoning.text} live={live && !item.reasoning.completed} />
  );
});

interface WorkBlockProps {
  readonly items: ReadonlyArray<Work>;
  readonly live: boolean;
}

/** The items are cut into blocks anew with each event: a block is the same one by what is in it. */
const sameWork = (before: WorkBlockProps, after: WorkBlockProps) =>
  before.live === after.live &&
  before.items.length === after.items.length &&
  before.items.every((item, index) => item === after.items[index]);

const WorkBlock = memo(function WorkBlock({ items, live }: WorkBlockProps) {
  const calls = items.flatMap((item) => (item.kind === "tool" ? [item.tool] : []));
  const rows = items.map((item, index) => <WorkItem key={index} item={item} live={live} />);
  // One thing is shorter than a line that says there was one thing.
  if (items.length === 1 || calls.length === 0) {
    // A call has room at its sides for its hover: without a group it lines up with the text. A
    // thought has none, and lines up as it is.
    return <div className={cn("flex min-w-0 flex-col", calls.length > 0 && "-mx-1.5")}>{rows}</div>;
  }
  const first = calls[0];
  const ends = calls.map((call) => call.completedAt ?? call.startedAt);
  return (
    <Activity
      calls={calls.map(callOf)}
      live={live}
      durationMs={live || first === undefined ? undefined : lasted(first.startedAt, ends.at(-1))}
    >
      {rows}
    </Activity>
  );
}, sameWork);

const Item = memo(function Item({
  item,
}: {
  readonly item: Exclude<TimelineItem, Work>;
}): ReactNode {
  const { live, modelName, handlers } = useContext(RunContext);
  switch (item.kind) {
    case "message":
      return (
        <Markdown streaming={live && !item.message.completed} renderLink={handlers.renderLink}>
          {item.message.text}
        </Markdown>
      );
    case "plan":
      return item.plan.markdown === undefined ? (
        <Plan steps={item.plan.steps ?? []} live={live} />
      ) : (
        <ProposedPlan>
          <Markdown>{item.plan.markdown}</Markdown>
        </ProposedPlan>
      );
    case "request":
      return <Request request={item.request} />;
    case "subagent": {
      const { subagent } = item;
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
        />
      );
    }
    case "workflow":
      return <WorkflowView workflow={item.workflow} />;
    case "step": {
      const { name, status, progress, error, startedAt, completedAt } = item.step;
      return (
        <Steps>
          <Step
            status={status === "completed" ? "done" : status}
            title={name}
            durationMs={lasted(startedAt, completedAt)}
          >
            {error ?? progress}
          </Step>
        </Steps>
      );
    }
    case "steer":
      return <UserMessage steered>{item.steer.text}</UserMessage>;
    case "compaction":
      return (
        <ContextCompacted
          before={item.compaction.beforeTokens}
          after={item.compaction.afterTokens}
        />
      );
    case "handoff": {
      const { from, model } = item.handoff;
      const before = new Map(from.map((each) => [keyOf(each), each]));
      return (
        <ModelSwitch
          handoff
          from={[...before].map(([id, each]) => ({ id, name: modelName(each) }))}
          to={{ id: keyOf(model), name: modelName(model) }}
        />
      );
    }
    case "problem":
      return (
        <Notice tone="warning" title={item.problem.problem}>
          {item.problem.details}
        </Notice>
      );
    default:
      return null;
  }
});

const LIVE: Readonly<Record<string, string>> = {
  queued: "Queued",
  running: "Working",
  waiting_children: "Waiting for its threads",
  waiting: "Waiting",
  paused: "Waiting for the limit to reset",
};

const errorText = (error: unknown): string | undefined =>
  typeof error === "string" ? error : field(error, "message");

function RunItems({
  run,
  items,
  started,
  live,
  root,
  modelName,
  handlers,
}: RunContext & {
  readonly run: string;
  readonly items: ReadonlyArray<TimelineItem>;
  readonly started: ReadonlyArray<string>;
}) {
  const threads = startedBy(items, started);
  const blocks = blocksOf(items, threads);
  const context = useMemo(
    () => ({ live, root, modelName, handlers }),
    [live, root, modelName, handlers],
  );
  return (
    <RunContext value={context}>
      <div
        data-slot="run-items"
        // Some items draw nothing (a checkpoint, what was allowed): alone, they take no gap.
        className="flex min-w-0 flex-col gap-3.5 empty:hidden"
      >
        {/* Items keep their place in a run, so a block's place is its key. */}
        {blocks.map((block, index) =>
          block.kind === "work" ? (
            <WorkBlock key={index} items={block.items} live={live && index === blocks.length - 1} />
          ) : block.kind === "threads" ? (
            <Fragment key={index}>{handlers.threads?.(run, block.ids)}</Fragment>
          ) : (
            <Item key={index} item={block.item} />
          ),
        )}
        {threads.rest.length === 0 ? null : handlers.threads?.(run, threads.rest)}
      </div>
    </RunContext>
  );
}

/**
 * The model or the effort changed since the run before, unless a handoff already says so. An
 * effort only one of them has is not a change: its provider may not have said it.
 */
function Switched({
  run,
  previous,
  modelName,
}: {
  readonly run: TimelineRun;
  readonly previous: TimelineRun | undefined;
  readonly modelName: (model: ModelSelection) => string;
}) {
  if (
    previous?.model === undefined ||
    run.model === undefined ||
    run.items.some((item) => item.kind === "handoff") ||
    (keyOf(previous.model) === keyOf(run.model) &&
      (previous.effort ?? run.effort) === (run.effort ?? previous.effort))
  ) {
    return null;
  }
  return (
    <ModelSwitch
      from={{ id: keyOf(previous.model), name: modelName(previous.model), effort: previous.effort }}
      to={{ id: keyOf(run.model), name: modelName(run.model), effort: run.effort }}
    />
  );
}

/** What a run used: a provider gives the total, or only its parts. */
const tokensOf = ({ usage }: TimelineRun): number | undefined =>
  usage?.totalTokens ??
  (usage?.outputTokens === undefined ? undefined : (usage.inputTokens ?? 0) + usage.outputTokens);

const ENDED: Readonly<Record<string, string>> = {
  cancelled: "Stopped",
  interrupted: "Interrupted: the process running it ended",
};

const NONE: ReadonlyArray<string> = [];

export function Run({
  run,
  previous,
  root,
  modelName,
  message,
  status,
  started = NONE,
  handlers,
  children,
  className,
}: {
  run: TimelineRun;
  /** The run before it on the thread: what changed since is said over the message. */
  previous: TimelineRun | undefined;
  /** Where the agent works: paths under it are written from it. */
  root: string | undefined;
  modelName: (model: ModelSelection) => string;
  /** The message that asked for it. */
  message: ReactNode;
  /** In place of what a run in progress says it is doing, such as "Queued after the last one". */
  status?: ReactNode;
  /** The threads it started, by id: each stands where the call that started it was. */
  started?: ReadonlyArray<string> | undefined;
  handlers: RunHandlers;
  /** More actions for the row under it: fork, roll back. */
  children?: ReactNode;
  className?: string | undefined;
}) {
  const working = LIVE[run.state];
  const ended = ENDED[run.state];
  const asked = run.items.some((item) => item.kind === "request" && item.request.status === "open");
  const error = errorText(run.error);
  const { model } = run;
  return (
    <article
      data-slot="run"
      data-state={run.state}
      className={cn("flex min-w-0 flex-col gap-5", className)}
    >
      <Switched run={run} previous={previous} modelName={modelName} />
      {message}
      {run.items.length === 0 && started.length === 0 ? null : (
        <RunItems
          run={run.run}
          items={run.items}
          started={started}
          live={run.state === "running"}
          root={root}
          modelName={modelName}
          handlers={handlers}
        />
      )}
      {run.state === "failed" ? (
        <Notice tone="problem" title="The run failed">
          {error}
        </Notice>
      ) : null}
      {ended === undefined ? null : <TimelineDivider>{ended}</TimelineDivider>}
      {working === undefined ? (
        <RunFooter
          model={model === undefined ? undefined : { id: keyOf(model), name: modelName(model) }}
          effort={run.effort}
          durationMs={lasted(run.createdAt, run.completedAt)}
          tokens={tokensOf(run)}
          cost={run.usage?.cost?.amount}
        >
          {run.text === undefined ? null : <CopyButton text={run.text} />}
          {children}
        </RunFooter>
      ) : asked ? null : run.state === "paused" && run.pausedUntil !== undefined ? (
        <LimitPause
          limit={model === undefined ? "a usage limit" : `the usage limit of ${modelName(model)}`}
          resetsAt={run.pausedUntil}
          actions={
            handlers.onOtherModel === undefined ? undefined : (
              <Button size="sm" variant="outline" onClick={handlers.onOtherModel}>
                Use another model
              </Button>
            )
          }
        />
      ) : (
        <Working since={run.createdAt}>{status ?? working}</Working>
      )}
    </article>
  );
}
