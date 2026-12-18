// A thread's transcript, unboxed: the user's messages in a bubble, the agent's text as it is,
// tool calls and other activity as quiet lines, approvals and child threads where they happened.
import { useState } from "react";

import type { ThreadInfo } from "nest";

import { api } from "./api.ts";
import { Markdown } from "./Markdown.tsx";
import type { Item, RunBlock } from "./transcript.ts";
import { isActive } from "./transcript.ts";
import { duration, Icon, useNow } from "./ui.tsx";

const TOOL_VERBS: Record<string, string> = {
  read: "Read",
  edit: "Edited",
  delete: "Deleted",
  move: "Moved",
  search: "Searched",
  execute: "Ran",
  fetch: "Fetched",
  think: "Thought",
};

const short = (value: unknown, limit = 2000) => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

const ToolLine = ({ item }: { item: Extract<Item, { kind: "tool" }> }) => {
  const [open, setOpen] = useState(false);
  const verb = TOOL_VERBS[item.toolKind];
  const title = verb !== undefined && !item.title.startsWith(verb) ? item.title : item.title;
  return (
    <div className={`activity tool ${item.status}`}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="activity-kind">{item.toolKind}</span>
        <span className="activity-title">{title}</span>
        {item.status === "running" ? <span className="pulse" /> : null}
        {item.status === "failed" ? <span className="failed-tag">failed</span> : null}
        {item.agent === undefined ? null : <span className="agent-tag">subagent</span>}
      </button>
      {open ? (
        <div className="activity-detail">
          {item.input === undefined ? null : <pre>{short(item.input)}</pre>}
          {item.output === undefined ? null : <pre>{short(item.output)}</pre>}
        </div>
      ) : null}
    </div>
  );
};

const Activity = ({ items }: { items: ReadonlyArray<Item> }) => {
  const [expanded, setExpanded] = useState(false);
  const hidden = expanded ? 0 : Math.max(0, items.length - 4);
  return (
    <div className="activities">
      {hidden > 0 ? (
        <button type="button" className="activity more" onClick={() => setExpanded(true)}>
          {hidden} earlier step{hidden === 1 ? "" : "s"}
        </button>
      ) : null}
      {items
        .slice(hidden)
        .map((item) =>
          item.kind === "tool" ? (
            <ToolLine key={item.id} item={item} />
          ) : item.kind === "reasoning" ? (
            <Reasoning key={item.id} item={item} />
          ) : null,
        )}
    </div>
  );
};

const Reasoning = ({ item }: { item: Extract<Item, { kind: "message" | "reasoning" }> }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="activity reasoning">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="activity-kind">thinking</span>
        <span className="activity-title">{item.text.split("\n")[0]}</span>
        {item.streaming ? <span className="pulse" /> : null}
      </button>
      {open ? <div className="activity-detail reasoning-text">{item.text}</div> : null}
    </div>
  );
};

const Request = ({
  item,
  readOnly,
}: {
  item: Extract<Item, { kind: "request" }>;
  readOnly: boolean;
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const answer = async (outcome: "allow_once" | "allow_always" | "reject") => {
    setBusy(true);
    try {
      await api.answer(item.id, outcome);
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
      setBusy(false);
    }
  };
  if (item.status !== "open") {
    const said =
      item.status === "cancelled"
        ? "not answered: the turn ended first"
        : item.outcome === "reject"
          ? "rejected"
          : item.outcome === "allow_always"
            ? "allowed for the session"
            : "allowed";
    return (
      <div className={`activity request-done ${item.outcome === "reject" ? "failed" : ""}`}>
        <span className="activity-kind">approval</span>
        <span className="activity-title">
          {item.title} · {said}
        </span>
      </div>
    );
  }
  return (
    <div className="card approval">
      <div className="card-head">
        <span className="amber">{Icon.dot}</span>
        <b>Approval needed</b>
        <small>{item.toolKind}</small>
      </div>
      <p>{item.title}</p>
      {error === undefined ? null : <p className="error-text">{error}</p>}
      {readOnly ? null : (
        <div className="card-actions">
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => void answer("reject")}
          >
            Reject
          </button>
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => void answer("allow_always")}
          >
            Allow for session
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void answer("allow_once")}
          >
            Allow
          </button>
        </div>
      )}
    </div>
  );
};

const Children = ({
  parentRun,
  runs,
  threads,
  onOpen,
}: {
  parentRun: string;
  runs: ReadonlyArray<string>;
  threads: ReadonlyArray<ThreadInfo>;
  onOpen: (thread: string) => void;
}) => {
  // A child thread's origin names the run that started it.
  const children = threads
    .filter((thread) => thread.origin.kind === "agent" && thread.origin.parentRun === parentRun)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <div className="card children">
      <div className="card-head">
        {Icon.branch}
        <b>Delegated</b>
        <small>
          {runs.length} child thread{runs.length === 1 ? "" : "s"}
        </small>
      </div>
      {children.map((thread) => (
        <button
          type="button"
          key={thread.id}
          className="child-row"
          onClick={() => onOpen(thread.id)}
        >
          <span className={`status-dot ${thread.status}`} />
          <span className="child-title">{thread.title}</span>
          <small>{thread.status.replace("_", " ")}</small>
          {Icon.chevron}
        </button>
      ))}
    </div>
  );
};

const RunMeta = ({ block }: { block: RunBlock }) => {
  const active = isActive(block.state);
  const now = useNow(active);
  const end = block.endedAt === undefined ? now : Date.parse(block.endedAt);
  const took = end - Date.parse(block.startedAt);
  const model = block.modelName ?? block.model;
  const state =
    block.state === "succeeded"
      ? undefined
      : block.state === "waiting_children"
        ? "waiting for child threads"
        : block.state === "queued"
          ? "queued"
          : block.state === "running"
            ? "working"
            : block.state;
  return (
    <div className="run-meta">
      {active ? <span className="pulse" /> : null}
      {state === undefined ? null : <span className={`state ${block.state}`}>{state}</span>}
      {model === undefined ? null : <span>{model}</span>}
      {block.effortName === undefined ? null : <span>{block.effortName}</span>}
      {block.state === "queued" ? null : <span>{duration(took)}</span>}
      {block.outputTokens === undefined ? null : <span>{block.outputTokens} tokens out</span>}
    </div>
  );
};

const Edits = ({ edits, onOpen }: { edits: ReadonlyArray<string>; onOpen: () => void }) => (
  <button type="button" className="card changes" onClick={onOpen}>
    <div className="card-head">
      <small>Changes</small>
    </div>
    {edits.map((path) => {
      const parts = path.split("/");
      const name = parts.pop() ?? path;
      const dir = parts.slice(-2).join("/");
      return (
        <div className="change-row" key={path}>
          {Icon.file}
          <small>{dir === "" ? "" : `…/${dir}/`}</small>
          <span>{name}</span>
        </div>
      );
    })}
  </button>
);

/** Runs of a thread: consecutive tool and reasoning items are one quiet group. */
export const Transcript = ({
  blocks,
  threads,
  onOpenThread,
  onOpenChanges,
}: {
  blocks: ReadonlyArray<RunBlock>;
  threads: ReadonlyArray<ThreadInfo>;
  onOpenThread: (thread: string) => void;
  onOpenChanges: () => void;
}) => (
  <div className="transcript">
    {blocks.map((block) => {
      const groups: Array<{ key: string; items: Array<Item> } | Item> = [];
      for (const item of block.items) {
        const quiet = item.kind === "tool" || item.kind === "reasoning";
        const last = groups.at(-1);
        if (quiet && last !== undefined && "items" in last) {
          last.items.push(item);
        } else if (quiet) {
          groups.push({ key: `g-${item.id}`, items: [item] });
        } else {
          groups.push(item);
        }
      }
      return (
        <section className="run" key={block.run}>
          {block.prompt.kind === "message" || block.prompt.kind === "steer" ? (
            <div className={`speech${block.state === "queued" ? " queued" : ""}`}>
              {block.prompt.text}
            </div>
          ) : (
            <div className="activity system-line">{block.prompt.text}</div>
          )}
          {groups.map((group) => {
            if ("items" in group) {
              return <Activity key={group.key} items={group.items} />;
            }
            switch (group.kind) {
              case "message":
                return (
                  <div
                    key={group.id}
                    className={group.agent === undefined ? "reply" : "reply subagent"}
                  >
                    {group.agent === undefined ? null : <small>subagent</small>}
                    <Markdown text={group.text} streaming={group.streaming} />
                  </div>
                );
              case "request":
                return <Request key={group.id} item={group} readOnly={false} />;
              case "steer":
                return (
                  <div key={group.id} className="speech steer">
                    <small>steered</small>
                    {group.text}
                  </div>
                );
              case "children":
                return (
                  <Children
                    key={group.id}
                    parentRun={block.run}
                    runs={group.runs}
                    threads={threads}
                    onOpen={onOpenThread}
                  />
                );
              case "note":
                return (
                  <div key={group.id} className={`activity note ${group.tone}`}>
                    {group.text}
                  </div>
                );
              default:
                return null;
            }
          })}
          {block.edits.length > 0 && block.endedAt !== undefined ? (
            <Edits edits={block.edits} onOpen={onOpenChanges} />
          ) : null}
          {block.error === undefined ? null : <div className="run-error">{block.error}</div>}
          <RunMeta block={block} />
        </section>
      );
    })}
  </div>
);
