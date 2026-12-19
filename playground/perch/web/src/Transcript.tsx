// A thread as a chat shows it, from Nest's timeline: each run's message, then what its agent
// said, thought, ran, planned and asked, in order. Tool calls between two messages fold into one
// line of activity, as Raycast's agents do, and open to show each call.
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  MessagesSquare,
  ArrowRightLeft,
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  Copy,
  FileDiff,
  FilePen,
  FileText,
  GitBranch,
  GitFork,
  Globe,
  ListTodo,
  Loader,
  Network,
  Paperclip,
  RotateCcw,
  Search,
  ShieldQuestion,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { Decision, PermissionRequest, QuestionAnswer, QuestionRequest } from "nest/schemas";
import type { TimelineItem, TimelineRun } from "nest/schemas";

import { forkThread, rollbackThread } from "./actions.ts";
import { api } from "./lib/api.ts";
import type { Catalog, ThreadInfo } from "./lib/api.ts";
import { countLines, diffTexts } from "./lib/diff.ts";
import {
  basename,
  dirname,
  duration,
  findModel,
  modelLabel,
  relative,
  tokens,
} from "./lib/model.ts";
import { fail, go, setState, useStore } from "./lib/store.ts";
import type { Outgoing } from "./lib/store.ts";
import { Markdown } from "./Markdown.tsx";
import { useConfirm } from "./ui.tsx";

type Run = typeof TimelineRun.Type;
type Item = typeof TimelineItem.Type;
type Tool = Extract<Item, { kind: "tool" }>["tool"];
type RequestItem = Extract<Item, { kind: "request" }>["request"];

const decodePermission = Schema.decodeUnknownOption(PermissionRequest);
const decodeQuestion = Schema.decodeUnknownOption(QuestionRequest);
const decodeDecision = Schema.decodeUnknownOption(Decision);
const decodeAnswer = Schema.decodeUnknownOption(QuestionAnswer);

const isRunning = (run: Run) =>
  run.state === "running" ||
  run.state === "queued" ||
  run.state === "waiting_children" ||
  run.state === "paused";

// A run's error as the timeline keeps it: whatever the run failed with, encoded, with its words.
const errorText = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && typeof error.message === "string"
    ? error.message
    : "The run failed.";

// Nest's own tools, as the person would say what they did.
const NEST_TOOLS: Readonly<Record<string, string>> = {
  start_thread: "Started a thread",
  list_agents: "Looked at what it can start",
  list_threads: "Listed threads",
  read_thread: "Read a thread",
  send_message: "Messaged a thread",
  wait_children: "Waited for its threads",
  wait_run: "Waited for a run",
  read_run: "Checked a run",
  steer_run: "Steered a run",
  cancel_run: "Stopped a run",
  answer_request: "Answered a request",
  list_harnesses: "Looked at the models",
};

/** A tool call's title, with Nest's tools (`nest: start_thread`, `mcp__nest__…`) in words. */
const titleOf = (tool: { readonly title: string }): string => {
  const match = /^(?:mcp__nest__|nest[:_.]\s*)([a-z_]+)/.exec(tool.title);
  return match?.[1] === undefined
    ? tool.title
    : (NEST_TOOLS[match[1]] ?? match[1].replaceAll("_", " "));
};

/** What a tool call's input says to show: the command, the file, the pattern. */
const inputString = (input: unknown, ...keys: ReadonlyArray<string>): string | undefined => {
  for (const key of keys) {
    if (Predicate.hasProperty(input, key) && typeof input[key] === "string") {
      return input[key];
    }
  }
  return undefined;
};

const commandOf = (tool: Tool) => inputString(tool.input, "command", "cmd");
const fileOf = (tool: Tool) =>
  tool.locations?.[0]?.path ??
  tool.diffs?.[0]?.path ??
  inputString(tool.input, "file_path", "path", "filePath");

const ToolIcon = ({ kind, size = 13 }: { readonly kind: string; readonly size?: number }) => {
  switch (kind) {
    case "read":
      return <FileText size={size} className="tool-icon" />;
    case "edit":
      return <FilePen size={size} className="tool-icon" />;
    case "delete":
      return <Trash2 size={size} className="tool-icon" />;
    case "move":
      return <ArrowRightLeft size={size} className="tool-icon" />;
    case "search":
      return <Search size={size} className="tool-icon" />;
    case "execute":
      return <SquareTerminal size={size} className="tool-icon" />;
    case "fetch":
      return <Globe size={size} className="tool-icon" />;
    default:
      return <Wrench size={size} className="tool-icon" />;
  }
};

// --- activity ----------------------------------------------------------------------------------

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** A group of tool calls in a sentence: "Read 3 files, ran pnpm test and edited App.tsx". */
const summarize = (tools: ReadonlyArray<Tool>, running: boolean): string => {
  const reads = new Set<string>();
  const edits = new Set<string>();
  const commands: Array<string> = [];
  let searches = 0;
  let fetches = 0;
  let others = 0;
  for (const tool of tools) {
    const file = fileOf(tool);
    switch (tool.kind) {
      case "read":
        reads.add(file ?? titleOf(tool));
        break;
      case "edit":
      case "delete":
      case "move":
        edits.add(file === undefined ? titleOf(tool) : basename(file));
        break;
      case "execute":
        commands.push(commandOf(tool) ?? titleOf(tool));
        break;
      case "search":
        searches++;
        break;
      case "fetch":
        fetches++;
        break;
      default:
        others++;
    }
  }
  const parts: Array<string> = [];
  if (reads.size > 0) {
    parts.push(
      reads.size === 1
        ? `read ${basename([...reads][0] ?? "")}`
        : `read ${plural(reads.size, "file", "files")}`,
    );
  }
  if (searches > 0) {
    parts.push(`searched ${plural(searches, "time", "times")}`);
  }
  if (commands.length > 0) {
    const first = commands[0] ?? "";
    parts.push(
      commands.length === 1 && first.length < 40
        ? `ran ${first}`
        : `ran ${plural(commands.length, "command", "commands")}`,
    );
  }
  if (fetches > 0) {
    parts.push(`fetched ${plural(fetches, "page", "pages")}`);
  }
  if (edits.size > 0) {
    const names = [...edits];
    parts.push(
      names.length <= 2
        ? `edited ${names.join(" and ")}`
        : `edited ${plural(names.length, "file", "files")}`,
    );
  }
  if (others > 0) {
    parts.push(`used ${plural(others, "tool", "tools")}`);
  }
  if (parts.length === 0) {
    return running ? "Working" : "Worked";
  }
  const sentence =
    parts.length === 1
      ? (parts[0] ?? "")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  const text = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  return running ? `${text}…` : text;
};

const ToolCall = ({
  tool,
  root,
  live,
}: {
  readonly tool: Tool;
  readonly root: string | undefined;
  readonly live: boolean;
}) => {
  const command = commandOf(tool);
  const file = fileOf(tool);
  const hasBody =
    command !== undefined ||
    tool.outputStream !== undefined ||
    (tool.diffs !== undefined && tool.diffs.length > 0) ||
    (tool.kind === "execute" && tool.output !== undefined) ||
    tool.status === "failed";
  const [open, setOpen] = useState(live && tool.status === "running" && tool.kind === "execute");
  // A command's output folds away once it has finished.
  const done = !live && tool.status !== "running";
  const [wasDone, setWasDone] = useState(done);
  if (wasDone !== done) {
    setWasDone(done);
    if (done && tool.kind === "execute") {
      setOpen(false);
    }
  }
  const output =
    tool.outputStream ??
    (typeof tool.output === "string"
      ? tool.output
      : tool.output === undefined
        ? undefined
        : JSON.stringify(tool.output, null, 2));
  return (
    <div className={`tool ${tool.status}`}>
      <button
        type="button"
        className="tool-head"
        onClick={() => setOpen((was) => !was)}
        disabled={!hasBody}
      >
        {tool.status === "running" ? (
          <Loader size={13} className="tool-icon spin-slow" />
        ) : (
          <ToolIcon kind={tool.kind} />
        )}
        <span className="tool-title">
          {command === undefined ? (
            file !== undefined && tool.kind !== "execute" ? (
              <>
                {titleOf(tool).replace(file, "").replace(relative(file, root), "").trim() ||
                  tool.kind}{" "}
                <code>{relative(file, root)}</code>
              </>
            ) : (
              titleOf(tool)
            )
          ) : (
            <code>{command}</code>
          )}
        </span>
        <span className="tool-state">
          {tool.status === "failed"
            ? "Failed"
            : tool.status === "running"
              ? ""
              : duration(tool.startedAt, tool.completedAt)}
        </span>
      </button>
      {open && hasBody ? (
        <div className="tool-body">
          {tool.diffs !== undefined && tool.diffs.length > 0 ? (
            tool.diffs.map((diff) => (
              <InlineDiff
                key={diff.path}
                path={relative(diff.path, root)}
                before={diff.oldText}
                after={diff.newText}
              />
            ))
          ) : (
            <div className="terminal">
              {command === undefined ? null : (
                <>
                  <span className="prompt">$ </span>
                  {command}
                  {"\n"}
                </>
              )}
              {output ?? ""}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};

const InlineDiff = ({
  path,
  before,
  after,
}: {
  readonly path: string;
  readonly before: string | undefined;
  readonly after: string | undefined;
}) => {
  const hunk = useMemo(() => diffTexts(before, after), [before, after]);
  const counts = countLines(hunk);
  return (
    <div className="diff-file" style={{ marginBottom: 6 }}>
      <div className="diff-file-head">
        <FileDiff size={13} />
        <span className="name">{basename(path)}</span>
        <span className="dir">{dirname(path)}</span>
        <span className="plus">+{counts.additions}</span>
        <span className="minus">−{counts.deletions}</span>
      </div>
      <div className="diff-lines">
        {hunk.lines.slice(0, 400).map((line, index) => (
          <div key={index} className={`diff-line ${line.kind}`}>
            <span className="ln">{line.kind === "remove" ? line.old : line.new}</span>
            <span className="tx">{line.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
};

const Activity = ({
  tools,
  reasoning,
  root,
  live,
}: {
  readonly tools: ReadonlyArray<Tool>;
  readonly reasoning: ReadonlyArray<string>;
  readonly root: string | undefined;
  readonly live: boolean;
}) => {
  const [open, setOpen] = useState(false);
  const shown = open || live;
  const failed = tools.filter((tool) => tool.status === "failed").length;
  return (
    <div className="activity">
      <button
        type="button"
        className="activity-toggle"
        aria-expanded={shown}
        onClick={() => setOpen((was) => !was)}
      >
        <span className={live ? "shimmer" : ""}>{summarize(tools, live)}</span>
        {failed > 0 ? <span className="chip bad">{failed} failed</span> : null}
        <ChevronRight size={12} className="caret" />
      </button>
      {shown ? (
        <div className="activity-list">
          {reasoning.length > 0 ? (
            <div className="reasoning-body" style={{ border: 0, padding: 0, margin: "2px 0 6px" }}>
              {reasoning.join("\n\n")}
            </div>
          ) : null}
          {tools.map((tool) => (
            <ToolCall key={tool.id} tool={tool} root={root} live={live} />
          ))}
        </div>
      ) : null}
    </div>
  );
};

const Reasoning = ({ text, live }: { readonly text: string; readonly live: boolean }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button
        type="button"
        className="activity-toggle"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        <span className={live ? "shimmer" : ""}>{live ? "Thinking…" : "Thought"}</span>
        <ChevronRight size={12} className="caret" />
      </button>
      {open || live ? <div className="reasoning-body">{text}</div> : null}
    </div>
  );
};

// --- requests ----------------------------------------------------------------------------------

const Approval = ({
  request,
  root,
}: {
  readonly request: RequestItem;
  readonly root: string | undefined;
}) => {
  const permission = decodePermission(request.payload);
  const [busy, setBusy] = useState(false);
  if (permission._tag === "None") {
    return null;
  }
  const payload = permission.value;
  const decision = decodeDecision(request.response);
  if (request.status !== "open") {
    const outcome = decision._tag === "Some" ? decision.value.outcome : undefined;
    // What was allowed shows as the tool call itself; only a refusal, or no answer, has a row.
    if (request.status !== "cancelled" && outcome !== "reject") {
      return null;
    }
    return (
      <div className="request-done">
        {request.status === "cancelled" ? (
          <X size={13} />
        ) : outcome === "reject" ? (
          <X size={13} style={{ color: "var(--remove)" }} />
        ) : (
          <Check size={13} style={{ color: "var(--add)" }} />
        )}
        <span>
          {payload.title} ·{" "}
          {request.status === "cancelled"
            ? "not answered"
            : outcome === "reject"
              ? "rejected"
              : outcome === "allow_always"
                ? "always allowed"
                : request.resolvedBy === "policy"
                  ? "allowed by its access"
                  : "allowed"}
        </span>
      </div>
    );
  }
  const command = inputString(payload.input, "command", "cmd");
  const file = inputString(payload.input, "file_path", "path");
  const answer = async (outcome: "allow_once" | "allow_always" | "reject") => {
    setBusy(true);
    try {
      await api.answer(request.id, { outcome });
    } catch (error) {
      fail(error);
      setBusy(false);
    }
  };
  return (
    <div className="card request-card">
      <div className="card-head">
        <ShieldQuestion size={15} />
        <b>{payload.title}</b>
        <span className="grow" />
        <span className="chip warn">Needs approval</span>
      </div>
      <div className="card-body">
        {command !== undefined || file !== undefined || payload.input !== undefined ? (
          <div className="request-detail">
            {command ??
              (file === undefined ? JSON.stringify(payload.input, null, 2) : relative(file, root))}
          </div>
        ) : null}
        <div className="actions">
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void answer("allow_once")}
          >
            Allow
          </button>
          {payload.allowAlways ? (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => void answer("allow_always")}
            >
              Always allow
            </button>
          ) : null}
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="button ghost"
            disabled={busy}
            onClick={() => void answer("reject")}
          >
            Reject
          </button>
        </div>
      </div>
    </div>
  );
};

const Question = ({ request }: { readonly request: RequestItem }) => {
  const decoded = decodeQuestion(request.payload);
  const [chosen, setChosen] = useState<Record<string, ReadonlyArray<string>>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  if (decoded._tag === "None") {
    return null;
  }
  const question = decoded.value;
  if (request.status !== "open") {
    const answer = decodeAnswer(request.response);
    const words =
      answer._tag === "None" || answer.value.cancelled === true
        ? "not answered"
        : Object.values(answer.value.answers)
            .map((value) => (Array.isArray(value) ? value.join(", ") : String(value)))
            .join(" · ");
    return (
      <div className="request-done">
        <Check size={13} style={{ color: "var(--add)" }} />
        <span>
          {question.title ?? question.questions[0]?.prompt ?? "Question"} · {words}
        </span>
      </div>
    );
  }
  const labelOf = (questionId: string, optionId: string) =>
    question.questions
      .find((each) => each.id === questionId)
      ?.options?.find((option) => option.id === optionId)?.label ?? optionId;
  // One question with one choice is answered by the choice itself.
  const oneTap = question.questions.length === 1 && question.questions[0]?.multiSelect !== true;
  const submit = async (
    cancelled: boolean,
    picks: Record<string, ReadonlyArray<string>> = chosen,
  ) => {
    setBusy(true);
    const answers: Record<string, string | ReadonlyArray<string>> = {};
    for (const each of question.questions) {
      const picked = picks[each.id] ?? [];
      const typed = text[each.id]?.trim();
      if (typed !== undefined && typed !== "") {
        answers[each.id] = each.multiSelect === true ? [...picked, typed] : typed;
      } else if (picked.length > 0) {
        answers[each.id] = each.multiSelect === true ? picked : (picked[0] ?? "");
      }
    }
    try {
      await api.answer(request.id, { answers, ...(cancelled ? { cancelled: true } : {}) });
    } catch (error) {
      fail(error);
      setBusy(false);
    }
  };
  const ready = question.questions.every(
    (each) => (chosen[each.id]?.length ?? 0) > 0 || (text[each.id]?.trim() ?? "") !== "",
  );
  return (
    <div className="card request-card">
      <div className="card-head">
        <ShieldQuestion size={15} />
        <b>{question.title ?? "A question"}</b>
      </div>
      <div className="card-body">
        {question.questions.map((each) => (
          <div key={each.id} className="question">
            <div className="prompt">{each.prompt}</div>
            {(each.options ?? []).map((option, index) => {
              const pressed = chosen[each.id]?.includes(option.id) === true;
              return (
                <button
                  key={option.id}
                  type="button"
                  className="option"
                  aria-pressed={pressed}
                  disabled={busy}
                  onClick={() =>
                    oneTap && (text[each.id]?.trim() ?? "") === ""
                      ? void submit(false, { [each.id]: [option.id] })
                      : setChosen((was) => {
                          const now = was[each.id] ?? [];
                          const next =
                            each.multiSelect === true
                              ? pressed
                                ? now.filter((id) => id !== option.id)
                                : [...now, option.id]
                              : [option.id];
                          return { ...was, [each.id]: next };
                        })
                  }
                >
                  <span className="key">{index + 1}</span>
                  <span>
                    {option.label}
                    {option.description === undefined ? null : <small>{option.description}</small>}
                  </span>
                </button>
              );
            })}
            {each.options === undefined ||
            each.options.length === 0 ||
            each.allowFreeText === true ? (
              <input
                className="field"
                placeholder={each.placeholder ?? "Your answer"}
                value={text[each.id] ?? ""}
                onChange={(event) => setText((was) => ({ ...was, [each.id]: event.target.value }))}
              />
            ) : null}
          </div>
        ))}
        <div className="actions">
          <button
            type="button"
            className="button primary"
            disabled={busy || !ready}
            onClick={() => void submit(false)}
          >
            Answer
            {Object.keys(chosen).length > 0 && question.questions.length === 1
              ? ` · ${labelOf(question.questions[0]?.id ?? "", chosen[question.questions[0]?.id ?? ""]?.[0] ?? "")}`
              : ""}
          </button>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="button ghost"
            disabled={busy}
            onClick={() => void submit(true)}
          >
            Skip
          </button>
        </div>
      </div>
    </div>
  );
};

// --- other items -------------------------------------------------------------------------------

const Plan = ({ plan }: { readonly plan: Extract<Item, { kind: "plan" }>["plan"] }) => {
  const steps = plan.steps ?? [];
  const done = steps.filter((step) => step.status === "completed").length;
  return (
    <div className="card plan-card">
      <div className="card-head">
        <ListTodo size={14} />
        <b>Plan</b>
        <span className="grow" />
        {steps.length > 0 ? (
          <span>
            {done} of {steps.length}
          </span>
        ) : null}
      </div>
      <div className="card-body">
        {plan.markdown === undefined ? null : <Markdown text={plan.markdown} />}
        {steps.map((step, index) => (
          <div key={step.id ?? index} className={`step ${step.status}`}>
            {step.status === "completed" ? (
              <CircleCheck size={13} />
            ) : step.status === "in_progress" ? (
              <CircleDot size={13} />
            ) : (
              <Circle size={13} />
            )}
            <span>{step.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
};

/** The files a run changed, from its tool calls' diffs, with their lines added and removed. */
const changesOf = (items: ReadonlyArray<Item>) => {
  const files = new Map<string, { before: string | undefined; after: string | undefined }>();
  for (const item of items) {
    if (item.kind !== "tool") {
      continue;
    }
    for (const diff of item.tool.diffs ?? []) {
      const known = files.get(diff.path);
      files.set(diff.path, {
        before: known === undefined ? diff.oldText : known.before,
        after: diff.newText,
      });
    }
  }
  return [...files.entries()].map(([path, texts]) => ({
    path,
    ...countLines(diffTexts(texts.before, texts.after)),
  }));
};

const Changes = ({
  run,
  root,
  live,
}: {
  readonly run: Run;
  readonly root: string | undefined;
  readonly live: boolean;
}) => {
  const files = useMemo(() => changesOf(run.items), [run.items]);
  if (files.length === 0) {
    return null;
  }
  return (
    <div className="card changes-card">
      <div className="card-head">
        <span>Changes</span>
        <span className="grow" />
        {live ? <span className="progress-line shimmer-line" /> : null}
      </div>
      {files.map((file) => (
        <button
          key={file.path}
          type="button"
          className="file-line"
          onClick={() => setState({ inspector: true, inspectorTab: "changes" })}
        >
          <FileText size={13} style={{ color: "var(--ink-faint)", flex: "none" }} />
          <span className="path">
            {dirname(relative(file.path, root)) === ""
              ? ""
              : `${dirname(relative(file.path, root))}/`}
            <b>{basename(file.path)}</b>
          </span>
          <span className="plus">+{file.additions}</span>
          <span className="minus">−{file.deletions}</span>
        </button>
      ))}
      {run.worktree === undefined || run.worktree.commits.length === 0 ? null : (
        <div className="card-body" style={{ paddingTop: 8, borderTop: "0.5px solid var(--line)" }}>
          {run.worktree.commits.map((commit) => (
            <div key={commit.sha} style={{ display: "flex", gap: 8, color: "var(--ink-soft)" }}>
              <GitBranch size={13} style={{ marginTop: 3 }} />
              <code style={{ color: "var(--ink-faint)" }}>{commit.sha.slice(0, 7)}</code>
              <span>{commit.subject}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const Subagent = ({ item }: { readonly item: Extract<Item, { kind: "subagent" }>["subagent"] }) => (
  <div className="card subagent-card">
    <div className="card-head">
      <Network size={14} />
      <b>{item.title ?? item.description ?? "Subagent"}</b>
      <span className="grow" />
      {item.state === "running" ? (
        <span className="spinner" />
      ) : (
        <span>{item.items.length} steps</span>
      )}
    </div>
    {item.prompt === undefined ? null : (
      <div className="card-body" style={{ color: "var(--ink-soft)" }}>
        {item.prompt.length > 240 ? `${item.prompt.slice(0, 240)}…` : item.prompt}
      </div>
    )}
  </div>
);

/** Threads a run started, under its reply: Nest's child runs, by their thread. */
const ChildThreads = ({
  run,
  threads,
}: {
  readonly run: Run;
  readonly threads: ReadonlyArray<ThreadInfo>;
}) => {
  const children = threads
    .filter((thread) => thread.origin.kind === "agent" && thread.origin.parentRun === run.run)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (children.length === 0) {
    return null;
  }
  return (
    <div className="card subagent-card">
      <div className="card-head">
        <Network size={14} />
        <b>{children.length === 1 ? "1 thread started" : `${children.length} threads started`}</b>
      </div>
      {children.map((thread) => (
        <button
          key={thread.id}
          type="button"
          className="child-line"
          onClick={() => go({ kind: "thread", thread: thread.id })}
        >
          {thread.status === "running" || thread.status === "queued" ? (
            <span className="spinner" />
          ) : thread.status === "failed" ? (
            <AlertTriangle size={13} style={{ color: "var(--remove)" }} />
          ) : (
            <CircleCheck size={13} style={{ color: "var(--add)" }} />
          )}
          <span style={{ flex: 1 }}>{thread.title}</span>
          <ChevronRight size={13} style={{ color: "var(--ink-faint)" }} />
        </button>
      ))}
    </div>
  );
};

// --- a run -------------------------------------------------------------------------------------

type Block =
  | {
      readonly kind: "activity";
      readonly key: string;
      readonly tools: Array<Tool>;
      readonly reasoning: Array<string>;
    }
  | { readonly kind: "item"; readonly key: string; readonly item: Item };

/** A run's items with the tool calls between messages gathered into activity. */
const blocksOf = (items: ReadonlyArray<Item>): ReadonlyArray<Block> => {
  const blocks: Array<Block> = [];
  for (const [index, item] of items.entries()) {
    const last = blocks.at(-1);
    if (item.kind === "tool") {
      if (last?.kind === "activity") {
        last.tools.push(item.tool);
      } else {
        blocks.push({
          kind: "activity",
          key: `a-${item.tool.id}`,
          tools: [item.tool],
          reasoning: [],
        });
      }
      continue;
    }
    if (item.kind === "reasoning" && item.reasoning.completed && last?.kind === "activity") {
      last.reasoning.push(item.reasoning.text);
      continue;
    }
    if (
      item.kind === "checkpoint" ||
      (item.kind === "message" && item.message.text.trim() === "")
    ) {
      continue;
    }
    blocks.push({ kind: "item", key: `i-${index}`, item });
  }
  return blocks;
};

const effortName = (catalog: Catalog | undefined, model: string | undefined, effort: string) =>
  findModel(catalog, model)?.efforts.find((each) => each.id === effort)?.label ??
  effort.charAt(0).toUpperCase() + effort.slice(1);

/**
 * What changed before a run, as T3 shows it above the message: a context handoff (Nest told a
 * session of another harness what it had not seen), or a model switched within one session.
 */
const Switch = ({
  run,
  before,
  catalog,
}: {
  readonly run: Run;
  readonly before: Run | undefined;
  readonly catalog: Catalog | undefined;
}) => {
  const handoff = run.items.find((item) => item.kind === "handoff");
  if (handoff !== undefined && handoff.kind === "handoff") {
    const from = handoff.handoff.from.at(-1) ?? before?.model;
    return (
      <div
        className="switch"
        title={`Told ${handoff.handoff.runs.length === 1 ? "1 run" : `${handoff.handoff.runs.length} runs`} of the thread`}
      >
        <ArrowRightLeft size={14} />
        <span>Context handoff</span>
        {from === undefined ? null : <span className="from">{modelLabel(catalog, from)}</span>}
        <ArrowRight size={12} />
        <span className="to">{modelLabel(catalog, handoff.handoff.model)}</span>
      </div>
    );
  }
  if (before?.model === undefined || run.model === undefined || before.model === run.model) {
    return null;
  }
  return (
    <div className="switch">
      <ArrowRightLeft size={14} />
      <span className="from">{modelLabel(catalog, before.model)}</span>
      <ArrowRight size={12} />
      <span className="to">{modelLabel(catalog, run.model)}</span>
    </div>
  );
};

/** The effort changed on the same model: a note under the message. */
const EffortChange = ({
  run,
  before,
  catalog,
}: {
  readonly run: Run;
  readonly before: Run | undefined;
  readonly catalog: Catalog | undefined;
}) =>
  before?.effort === undefined ||
  run.effort === undefined ||
  before.effort === run.effort ||
  before.model !== run.model ? null : (
    <div className="speech-meta">
      {effortName(catalog, before.model, before.effort)}
      <ArrowRight size={11} />
      {effortName(catalog, run.model, run.effort)}
    </div>
  );

/** A thread another thread started: its first message, under the name of the thread that sent it. */
const Origin = ({ parent, prompt }: { readonly parent: ThreadInfo; readonly prompt: string }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className={`origin${open ? " open" : ""}`}>
      <div className="origin-head">
        <MessagesSquare size={14} />
        <button
          type="button"
          className="origin-parent"
          onClick={() => go({ kind: "thread", thread: parent.id })}
        >
          {parent.title}
        </button>
        <button
          type="button"
          className="origin-toggle"
          onClick={() => setOpen((was) => !was)}
          aria-expanded={open}
        >
          <span className="origin-first">{prompt.split("\n")[0]}</span>
          <ChevronDown size={14} style={{ transform: open ? "rotate(180deg)" : undefined }} />
        </button>
      </div>
      {open ? (
        <div className="origin-body">
          <Markdown text={prompt} />
        </div>
      ) : null}
    </div>
  );
};

const RunView = memo(function RunView({
  run,
  root,
  catalog,
  threads,
  thread,
  last,
  before,
  from,
  behind,
}: {
  /** An earlier run of the thread is still working, so this one waits its turn. */
  readonly behind: boolean;
  readonly run: Run;
  readonly root: string | undefined;
  readonly catalog: Catalog | undefined;
  readonly threads: ReadonlyArray<ThreadInfo>;
  readonly thread: string;
  readonly last: boolean;
  /** The run before it on the thread, for what changed between them. */
  readonly before: Run | undefined;
  /** The thread whose agent sent this run's message: shown as where it came from, not as a bubble. */
  readonly from: ThreadInfo | undefined;
}) {
  const live = isRunning(run);
  const blocks = useMemo(() => blocksOf(run.items), [run.items]);
  const { confirm, element } = useConfirm();
  const lastBlock = blocks.at(-1);
  const streamingText =
    live &&
    lastBlock?.kind === "item" &&
    lastBlock.item.kind === "message" &&
    !lastBlock.item.message.completed;
  const working =
    live &&
    !streamingText &&
    !(lastBlock?.kind === "activity" && lastBlock.tools.some((tool) => tool.status === "running"));
  const hasOpenRequest = run.items.some(
    (item) => item.kind === "request" && item.request.status === "open",
  );
  return (
    <div className="turn">
      <Switch run={run} before={before} catalog={catalog} />
      <div className="speech">
        {run.attachments !== undefined && run.attachments.length > 0 ? (
          <div className="attachments">
            {run.attachments.map((attachment, index) =>
              "id" in attachment && attachment.mediaType?.startsWith("image/") === true ? (
                <img
                  key={index}
                  className="thumb"
                  src={api.attachmentUrl(attachment.id)}
                  alt={attachment.name ?? "Attached image"}
                />
              ) : (
                <span key={index} className="file-chip">
                  <Paperclip size={12} />
                  {attachment.name ??
                    ("path" in attachment
                      ? basename(attachment.path)
                      : "url" in attachment
                        ? attachment.url
                        : "Attachment")}
                </span>
              ),
            )}
          </div>
        ) : null}
        {from === undefined ? (
          <div className="bubble">{run.prompt}</div>
        ) : (
          <Origin parent={from} prompt={run.prompt} />
        )}
        <EffortChange run={run} before={before} catalog={catalog} />
      </div>
      {blocks.map((block, index) => {
        const tail = index === blocks.length - 1;
        if (block.kind === "activity") {
          return (
            <Activity
              key={block.key}
              tools={block.tools}
              reasoning={block.reasoning}
              root={root}
              live={live && tail}
            />
          );
        }
        const item = block.item;
        switch (item.kind) {
          case "message":
            return (
              <div
                key={block.key}
                className={`agent-text${live && !item.message.completed ? " streaming" : ""}`}
              >
                <Markdown text={item.message.text} />
              </div>
            );
          case "reasoning":
            return (
              <Reasoning
                key={block.key}
                text={item.reasoning.text}
                live={live && !item.reasoning.completed}
              />
            );
          case "plan":
            return <Plan key={block.key} plan={item.plan} />;
          case "request":
            return item.request.kind === "question" ? (
              <Question key={block.key} request={item.request} />
            ) : (
              <Approval key={block.key} request={item.request} root={root} />
            );
          case "subagent":
            return <Subagent key={block.key} item={item.subagent} />;
          case "steer":
            return (
              <div key={block.key} className="speech">
                <div className="bubble steer">{item.steer.text}</div>
                <div className="speech-meta">Added while it worked</div>
              </div>
            );
          case "handoff":
            return null;
          case "compaction":
            return (
              <div key={block.key} className="marker">
                Context compacted
                {item.compaction.beforeTokens === undefined
                  ? ""
                  : ` · ${tokens(item.compaction.beforeTokens)} → ${tokens(item.compaction.afterTokens)}`}
              </div>
            );
          case "problem":
            return (
              <div key={block.key} className="problem">
                <AlertTriangle size={14} style={{ flex: "none", marginTop: 3 }} />
                <div>
                  {item.problem.problem}
                  {item.problem.details === undefined ? null : (
                    <div className="detail">{item.problem.details}</div>
                  )}
                </div>
              </div>
            );
          default:
            return <Fragment key={block.key} />;
        }
      })}
      {working && !hasOpenRequest ? (
        <div className="thinking">
          <span className="spinner" />
          <span className="shimmer">
            {run.state === "queued" && behind ? (
              "Queued after the current turn"
            ) : run.state === "waiting_children" ? (
              "Waiting for its threads"
            ) : run.state === "paused" ? (
              "Paused until its usage limit resets"
            ) : (
              <>
                Working for <Elapsed since={run.createdAt} />
              </>
            )}
          </span>
        </div>
      ) : null}
      <Changes run={run} root={root} live={live} />
      <ChildThreads run={run} threads={threads} />
      {run.state === "failed" ? (
        <div className="problem">
          <AlertTriangle size={14} style={{ flex: "none", marginTop: 3 }} />
          <div style={{ whiteSpace: "pre-wrap" }}>{errorText(run.error)}</div>
        </div>
      ) : null}
      {run.state === "cancelled" ? <div className="marker">Cancelled</div> : null}
      {run.state === "interrupted" ? (
        <div className="marker">Interrupted when Perch stopped</div>
      ) : null}
      {live ? null : (
        <div className="run-foot">
          <span>{modelLabel(catalog, run.model)}</span>
          {run.effort === undefined ? null : <span>{run.effort}</span>}
          {run.mode === undefined ? null : <span>{run.mode}</span>}
          <span>{duration(run.createdAt, run.completedAt)}</span>
          {run.usage?.outputTokens === undefined ? null : (
            <span>{tokens((run.usage.inputTokens ?? 0) + run.usage.outputTokens)} tokens</span>
          )}
          <span style={{ flex: 1 }} />
          {run.text === undefined ? null : (
            <button
              type="button"
              className="icon-button"
              title="Copy reply"
              onClick={() => void navigator.clipboard.writeText(run.text ?? "")}
            >
              <Copy />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title="Fork from here"
            onClick={() => void forkThread(thread, run.run)}
          >
            <GitFork />
          </button>
          {last ? null : (
            <button
              type="button"
              className="icon-button"
              title="Roll back to here"
              onClick={() =>
                void confirm(
                  "Roll back to here?",
                  "The runs after this one leave the conversation, and the files go back to how they were after it. The checkpoints keep what is discarded.",
                  "Roll back",
                ).then((yes) => (yes ? rollbackThread(thread, run.run) : undefined))
              }
            >
              <RotateCcw />
            </button>
          )}
        </div>
      )}
      {element}
    </div>
  );
});

/** Seconds since `since`, ticking: "4s", "1m 12s". */
const Elapsed = ({ since }: { readonly since: string }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return (
    <span className="elapsed">
      {seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}
    </span>
  );
};

/** A message sent and not yet in the timeline: its bubble, and the turn's working row. */
const OutgoingView = ({
  message,
  behind,
}: {
  readonly message: Outgoing;
  readonly behind: boolean;
}) => (
  <div className="turn">
    <div className="speech">
      {message.attachments > 0 ? (
        <div className="attachments">
          <span className="file-chip">
            <Paperclip size={12} />
            {message.attachments === 1 ? "1 attachment" : `${message.attachments} attachments`}
          </span>
        </div>
      ) : null}
      <div className="bubble">{message.text}</div>
    </div>
    <div className="thinking">
      <span className="spinner" />
      <span className="shimmer">
        {behind ? (
          "Queued after the current turn"
        ) : (
          <>
            Working for <Elapsed since={message.at} />
          </>
        )}
      </span>
    </div>
  </div>
);

export const Transcript = ({
  runs,
  root,
  thread,
  parent,
}: {
  readonly runs: ReadonlyArray<Run>;
  readonly root: string | undefined;
  readonly thread: string;
  /** The thread that started this one, when its first run is shown. */
  readonly parent?: ThreadInfo | undefined;
}) => {
  const catalog = useStore((state) => state.catalog);
  const threads = useStore((state) => state.threads);
  const sent = useStore((state) => state.outgoing[thread] ?? NO_OUTGOING);
  const known = new Set(runs.map((run) => run.run));
  const pending = sent.filter((each) => each.run === undefined || !known.has(each.run));
  const liveIndex = runs.findIndex((run) => isRunning(run) && run.state !== "queued");
  return (
    <>
      {runs.map((run, index) => (
        <RunView
          key={run.run}
          run={run}
          before={runs[index - 1]}
          from={index === 0 ? parent : undefined}
          root={root}
          catalog={catalog}
          threads={threads}
          thread={thread}
          last={index === runs.length - 1}
          behind={liveIndex !== -1 && liveIndex < index}
        />
      ))}
      {pending.map((message, index) => (
        <OutgoingView key={message.key} message={message} behind={liveIndex !== -1 || index > 0} />
      ))}
    </>
  );
};

const NO_OUTGOING: ReadonlyArray<Outgoing> = [];

export const runIsLive = isRunning;
export type { Run as TimelineRunType };
