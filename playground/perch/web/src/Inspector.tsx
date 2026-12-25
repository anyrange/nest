// Beside a thread: what it changed in its files (Nest's thread diff, from its first checkpoint or
// the commit its worktree began at), its runs with their timings, tokens and attempts, and what
// Nest knows of it.
import {
  FileDiffIcon,
  GitCompare,
  History,
  Info,
  Maximize2,
  Minimize2,
  PanelRightClose,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ContextBreakdown } from "@/components/nestcn/context-meter";
import { DiffStat, FileDiff } from "@/components/nestcn/diff";
import { useNow } from "@/hooks/use-now";
import { basename, dirname, formatAgo, formatDuration, formatTokens } from "@/lib/agent-format";
import { parsePatch } from "@/lib/patch";

import { api } from "./lib/api.ts";
import type { Diff, RunInfo, ThreadInfo } from "./lib/api.ts";
import { modelLabel, statusWords } from "./lib/model.ts";
import { fail, setState, useStore } from "./lib/store.ts";
import type { InspectorTab } from "./lib/store.ts";
import { workspaceOf } from "./ThreadView.tsx";
import { mod } from "./ui.tsx";

const Changes = ({ thread }: { readonly thread: ThreadInfo }) => {
  const version = useStore((state) => state.changes[thread.id] ?? 0);
  const [diff, setDiff] = useState<Diff | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const asked = useRef(0);
  const read = async () => {
    const number = ++asked.current;
    setLoading(true);
    try {
      const result = await api.threadDiff(thread.id);
      // One asked for later is the one to show.
      if (number === asked.current) {
        setDiff(result);
        setError(undefined);
      }
    } catch (error_) {
      if (number === asked.current) {
        setError(error_ instanceof Error ? error_.message : String(error_));
      }
    }
    if (number === asked.current) {
      setLoading(false);
    }
  };
  useEffect(() => {
    const timer = setTimeout(() => void read(), 150);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- read again when its files change
  }, [thread.id, version]);
  const files = useMemo(() => (diff === undefined ? [] : parsePatch(diff.patch)), [diff]);
  if (error !== undefined) {
    return <div className="inspector-empty">{error}</div>;
  }
  if (diff === undefined) {
    return <div className="inspector-empty">{loading ? <span className="spinner" /> : null}</div>;
  }
  if (diff.files.length === 0) {
    return (
      <div className="inspector-empty">
        <GitCompare size={22} />
        <div>No changes yet.</div>
        <div style={{ color: "var(--ink-faint)" }}>
          What it edits shows here, against where the thread began.
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="diff-summary">
        <span>{diff.files.length === 1 ? "1 file" : `${diff.files.length} files`} changed</span>
        <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
        <span className="grow" />
        {diff.base === undefined ? null : (
          <code style={{ color: "var(--ink-faint)" }}>{diff.base.slice(0, 7)}</code>
        )}
        <button
          type="button"
          className="icon-button"
          title="Read again"
          onClick={() => void read()}
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="flex flex-col gap-2 select-text">
        {files.map((file) => (
          <FileDiff key={file.path} file={file} />
        ))}
      </div>
      {diff.truncated ? (
        <div className="inspector-empty">The rest of the diff is too long to show.</div>
      ) : null}
      {diff.files
        .filter((each) => !files.some((file) => file.path === each.path))
        .map((each) => (
          <div key={each.path} className="diff-file">
            <div className="diff-file-head">
              <FileDiffIcon size={13} />
              <span className="name">{basename(each.path)}</span>
              <span className="dir">{dirname(each.path)}</span>
              <span className="chip">{each.status}</span>
            </div>
          </div>
        ))}
    </>
  );
};

const inputText = (run: RunInfo) =>
  run.input.kind === "message" ? run.input.text : "Its child threads ended";

const tokens = (count: number | undefined) => (count === undefined ? "–" : formatTokens(count));

const Runs = ({ thread }: { readonly thread: ThreadInfo }) => {
  const catalog = useStore((state) => state.catalog);
  const after = useStore((state) => state.timelines[thread.id]?.after);
  const [runs, setRuns] = useState<ReadonlyArray<RunInfo> | undefined>();
  const isWorking = runs?.some((run) => run.endedAt === undefined) === true;
  const now = useNow(true, isWorking ? 1000 : 30_000);
  useEffect(() => {
    let isLast = true;
    const timer = setTimeout(() => {
      void api
        .runs(thread.id)
        .then((read) => (isLast ? setRuns(read) : undefined))
        .catch(fail);
    }, 200);
    return () => {
      isLast = false;
      clearTimeout(timer);
    };
  }, [thread.id, after]);
  if (runs === undefined) {
    return (
      <div className="inspector-empty">
        <span className="spinner" />
      </div>
    );
  }
  return (
    <div className="runs-list">
      {runs.map((run) => {
        const usage = run.usage;
        const queued =
          run.startedAt === undefined
            ? undefined
            : Date.parse(run.startedAt) - Date.parse(run.createdAt);
        return (
          <div key={run.id} className="run">
            <div className="run-head">
              <b title={inputText(run)}>{inputText(run)}</b>
              <span
                className={`chip ${run.state === "succeeded" ? "good" : run.state === "failed" ? "bad" : run.state === "running" ? "accent" : ""}`}
              >
                {run.state}
              </span>
            </div>
            <div className="stats">
              <div>
                <small>Model</small>
                <span>{modelLabel(catalog, run.model)}</span>
              </div>
              <div>
                <small>Took</small>
                <span>
                  {formatDuration(
                    (run.endedAt === undefined ? now : Date.parse(run.endedAt)) -
                      Date.parse(run.startedAt ?? run.createdAt),
                  )}
                </span>
              </div>
              <div>
                <small>Queued</small>
                <span>{queued === undefined ? "–" : `${queued}ms`}</span>
              </div>
              <div>
                <small>Tokens in</small>
                <span>{tokens(usage?.inputTokens)}</span>
              </div>
              <div>
                <small>Tokens out</small>
                <span>{tokens(usage?.outputTokens)}</span>
              </div>
              <div>
                <small>Attempts</small>
                <span>{run.attempts}</span>
              </div>
              {usage?.cost === undefined ? null : (
                <div>
                  <small>Cost</small>
                  <span>
                    {usage.cost.amount.toFixed(4)} {usage.cost.currency}
                  </span>
                </div>
              )}
              <div>
                <small>Access</small>
                <span>
                  {run.access?.level ?? "default"} · {run.permissions}
                </span>
              </div>
              <div>
                <small>Started</small>
                <span>{formatAgo(Date.parse(run.createdAt), now)} ago</span>
              </div>
            </div>
            {run.problems.length > 0 ? (
              <div className="problem" style={{ marginBottom: 0 }}>
                {run.problems.map((problem) => problem.problem).join(" · ")}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

const About = ({ thread }: { readonly thread: ThreadInfo }) => {
  const contextUsed = useStore((state) => state.timelines[thread.id]?.contextUsed);
  const contextSize = useStore((state) => state.timelines[thread.id]?.contextSize);
  const { root, worktree } = workspaceOf(thread);
  const used = contextUsed ?? thread.contextUsed;
  const size = contextSize ?? thread.contextSize;
  return (
    <dl className="kv">
      <dt>Status</dt>
      <dd>{statusWords[thread.status]}</dd>
      <dt>Works in</dt>
      <dd>
        <code>{root ?? "–"}</code>
        {worktree ? " (worktree)" : ""}
      </dd>
      <dt>Runs</dt>
      <dd>{thread.runs}</dd>
      <dt>Checkpoints</dt>
      <dd>{thread.checkpoints?.length ?? 0}</dd>
      <dt>Created</dt>
      <dd>{new Date(thread.createdAt).toLocaleString()}</dd>
      <dt>Thread</dt>
      <dd>
        <code>{thread.id}</code>
      </dd>
      {used === undefined ? null : (
        <>
          <dt>Context</dt>
          <dd>
            {size === undefined ? tokens(used) : <ContextBreakdown used={used} limit={size} />}
          </dd>
        </>
      )}
    </dl>
  );
};

const TABS: ReadonlyArray<{ id: InspectorTab; label: string; icon: React.ReactNode }> = [
  { id: "changes", label: "Changes", icon: <GitCompare size={14} /> },
  { id: "runs", label: "Runs", icon: <History size={14} /> },
  { id: "files", label: "Thread", icon: <Info size={14} /> },
];

export const Inspector = ({ threadId }: { readonly threadId: string }) => {
  const thread = useStore(
    (state) =>
      state.threads.find((each) => each.id === threadId) ??
      state.archived?.find((each) => each.id === threadId),
  );
  const tab = useStore((state) => state.inspectorTab);
  const [wide, setWide] = useState(false);
  const resizing = useRef(false);
  if (thread === undefined) {
    return null;
  }
  return (
    <aside className="inspector" style={wide ? { width: "64%" } : undefined}>
      <div className="inspector-top drag">
        <div className="segmented no-drag">
          {TABS.map((each) => (
            <button
              key={each.id}
              type="button"
              aria-pressed={tab === each.id}
              onClick={() => setState({ inspectorTab: each.id })}
            >
              {each.icon}
              {each.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-button"
          title={wide ? "Narrower" : "Wider"}
          onClick={() => setWide((was) => !was)}
        >
          {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button
          type="button"
          className="icon-button"
          title={`Close (${mod}I)`}
          onClick={() => setState({ inspector: false })}
        >
          <PanelRightClose size={15} />
        </button>
      </div>
      <div className="inspector-body">
        {tab === "changes" ? (
          <Changes key={thread.id} thread={thread} />
        ) : tab === "runs" ? (
          <Runs key={thread.id} thread={thread} />
        ) : (
          <About thread={thread} />
        )}
      </div>
      <div
        className="inspector-resize"
        onPointerDown={(event) => {
          resizing.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (resizing.current) {
            const width = Math.min(
              window.innerWidth * 0.7,
              Math.max(360, window.innerWidth - event.clientX),
            );
            document.documentElement.style.setProperty("--inspector-w", `${width}px`);
            setWide(false);
          }
        }}
        onPointerUp={() => {
          resizing.current = false;
        }}
      />
    </aside>
  );
};
