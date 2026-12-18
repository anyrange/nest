// The inspector beside a thread: its changes (git's diff of the directory its runs work in), and
// what Nest has of its runs (model, attempts, usage, the worktree and what was committed there).
import { useEffect, useState } from "react";

import type { DiffFile, DiffResponse, ThreadResponse } from "../../shared/api.ts";
import { api } from "./api.ts";
import { ago, duration, Icon } from "./ui.tsx";

const FileDiff = ({ file }: { file: DiffFile }) => {
  const [open, setOpen] = useState(true);
  const parts = file.path.split("/");
  const name = parts.pop() ?? file.path;
  const dir = parts.join("/");
  return (
    <section className="diff-file">
      <button
        type="button"
        className="diff-head"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {Icon.file}
        <b>{name}</b>
        <small className="diff-dir">{dir === "" ? "" : `${dir}/`}</small>
        {file.status === "untracked" || file.status === "added" ? <small>new</small> : null}
        {file.status === "deleted" ? <small>deleted</small> : null}
        <span className="spacer" />
        <span className="add">+{file.additions}</span>
        <span className="remove">−{file.deletions}</span>
      </button>
      {open ? (
        file.binary ? (
          <div className="diff-note">Binary file</div>
        ) : (
          <div className="diff-body">
            {file.hunks.map((hunk, h) => (
              <div key={h}>
                {h === 0 ? null : <div className="diff-gap">{hunk.header}</div>}
                {hunk.lines.map((line, index) => (
                  <code key={index} className={line.kind}>
                    <span>{line.kind === "remove" ? line.old : line.new}</span>
                    {line.text === "" ? " " : line.text}
                  </code>
                ))}
              </div>
            ))}
          </div>
        )
      ) : null}
    </section>
  );
};

/** The open thread's diff, read again on each `version`; a diff of another thread is not shown. */
export const useDiff = (thread: string | undefined, version: number) => {
  const [read, setRead] = useState<{ thread: string; diff: DiffResponse }>();
  useEffect(() => {
    if (thread === undefined) {
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void api.diff(thread).then(
        (diff) => live && setRead({ thread, diff }),
        () => live && setRead({ thread, diff: { files: [], note: "The diff could not be read." } }),
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [thread, version]);
  return read !== undefined && read.thread === thread ? read.diff : undefined;
};

const RunPane = ({ detail }: { detail: ThreadResponse }) => {
  const runs = detail.runs.toReversed();
  return (
    <div className="run-pane">
      <dl>
        <dt>Thread</dt>
        <dd>
          <code>{detail.thread.id}</code>
        </dd>
        <dt>Status</dt>
        <dd>{detail.thread.status.replace("_", " ")}</dd>
        <dt>Works in</dt>
        <dd>
          {detail.workspace !== undefined ? (
            <>
              <code>{detail.workspace.path}</code>
              <small>
                worktree {detail.workspace.details["branch"] ?? ""} · {detail.workspace.retain}
              </small>
            </>
          ) : detail.data?.workspace === "worktree" ? (
            "a worktree, made when the first run starts"
          ) : (
            <code>{detail.data?.root ?? "—"}</code>
          )}
        </dd>
      </dl>
      {runs.map((run) => (
        <section key={run.id} className="run-card">
          <div className="run-card-head">
            <span className={`status-dot ${run.state}`} />
            <b>{run.input.kind === "message" ? run.input.text.slice(0, 60) : run.input.kind}</b>
            <span className="spacer" />
            <small>{ago(run.createdAt)}</small>
          </div>
          <dl>
            <dt>Run</dt>
            <dd>
              <code>{run.id}</code>
            </dd>
            <dt>State</dt>
            <dd>{run.state}</dd>
            <dt>Model</dt>
            <dd>
              {run.settings?.modelName ?? run.model ?? "—"}
              {run.settings?.effortName === undefined ? null : ` · ${run.settings.effortName}`}
            </dd>
            <dt>Access</dt>
            <dd>
              {run.access?.level ?? "agent's"} · {run.permissions}
            </dd>
            <dt>Attempts</dt>
            <dd>{run.attempts}</dd>
            {run.endedAt === undefined ? null : (
              <>
                <dt>Took</dt>
                <dd>{duration(Date.parse(run.endedAt) - Date.parse(run.createdAt))}</dd>
              </>
            )}
            {run.usage === undefined ? null : (
              <>
                <dt>Tokens</dt>
                <dd>
                  {run.usage.inputTokens ?? 0} in · {run.usage.outputTokens ?? 0} out
                  {run.usage.cost === undefined
                    ? ""
                    : ` · ${run.usage.cost.amount.toFixed(4)} ${run.usage.cost.currency}`}
                </dd>
              </>
            )}
            {run.parentRun === undefined ? null : (
              <>
                <dt>Parent</dt>
                <dd>
                  <code>{run.parentRun}</code> · depth {run.depth}
                </dd>
              </>
            )}
            {run.worktree === undefined ? null : (
              <>
                <dt>Commits</dt>
                <dd>
                  {run.worktree.commits.length === 0
                    ? "none"
                    : run.worktree.commits.map((commit) => (
                        <div key={commit.sha}>
                          <code>{commit.sha.slice(0, 7)}</code> {commit.subject}
                        </div>
                      ))}
                  {run.worktree.uncommitted ? <small>uncommitted changes left</small> : null}
                </dd>
              </>
            )}
            {run.problems.length === 0 ? null : (
              <>
                <dt>Problems</dt>
                <dd>{run.problems.map((p) => p.problem).join("; ")}</dd>
              </>
            )}
          </dl>
        </section>
      ))}
    </div>
  );
};

export const Inspector = ({
  detail,
  diff,
  tab,
  onTab,
  onClose,
}: {
  detail: ThreadResponse | undefined;
  diff: DiffResponse | undefined;
  tab: "changes" | "run";
  onTab: (tab: "changes" | "run") => void;
  onClose: () => void;
}) => {
  const additions = diff?.files.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = diff?.files.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  return (
    <aside className="inspector">
      <div className="inspector-bar">
        <nav className="segmented">
          <button type="button" aria-pressed={tab === "changes"} onClick={() => onTab("changes")}>
            ‹ › Changes
            {diff !== undefined && diff.files.length > 0 ? (
              <small>{diff.files.length}</small>
            ) : null}
          </button>
          <button type="button" aria-pressed={tab === "run"} onClick={() => onTab("run")}>
            Runs
          </button>
        </nav>
        <button type="button" className="icon-button" title="Close (⌘I)" onClick={onClose}>
          {Icon.panel}
        </button>
      </div>
      <div className="inspector-body">
        {tab === "run" ? (
          detail === undefined ? null : (
            <RunPane detail={detail} />
          )
        ) : diff === undefined ? (
          <div className="empty-pane">Reading the diff…</div>
        ) : diff.files.length === 0 ? (
          <div className="empty-pane">
            <b>No changes</b>
            <small>
              {diff.note ??
                `Nothing differs from ${diff.base ?? "HEAD"} in ${diff.cwd ?? "the workspace"}.`}
            </small>
          </div>
        ) : (
          <>
            <div className="diff-summary">
              <small>
                {diff.files.length} file{diff.files.length === 1 ? "" : "s"} against{" "}
                {diff.base === undefined ? "HEAD" : diff.base.slice(0, 10)}
              </small>
              <span className="spacer" />
              <span className="add">+{additions}</span>
              <span className="remove">−{deletions}</span>
            </div>
            {diff.files.map((file) => (
              <FileDiff key={file.path} file={file} />
            ))}
          </>
        )}
      </div>
    </aside>
  );
};
