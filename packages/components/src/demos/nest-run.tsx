import type { TimelineItem, TimelineRun } from "@anyrange/nest/schemas";
import { useEffect, useState } from "react";

import { NestRun } from "@/components/nest/nest-run";

const start = Date.now() - 42_000;
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();

const before = 'const base = options.base ?? "HEAD";\nreturn git.addWorktree(path, base);\n';
const after =
  'const base = await git.resolveBranch(options.base ?? "HEAD");\nreturn git.addWorktree(path, base);\n';

const answer = `The worktree now starts from the **branch** when a tag has the same name.

- \`resolveBranch\` asks for \`refs/heads/v2\` first and falls back to the short name.
- \`workspace.test.ts\` covers a branch and a tag of one name.`;

const steps = (done: number) =>
  ["Resolve the branch first", "Test a shared name", "Run the checks"].map((text, index) => ({
    text,
    status:
      index < done
        ? ("completed" as const)
        : index === done
          ? ("in_progress" as const)
          : ("pending" as const),
  }));

const items: ReadonlyArray<TimelineItem> = [
  {
    kind: "reasoning",
    reasoning: {
      id: "r1",
      text: "The short name goes to git as it is. Git looks in refs/tags before refs/heads, so the tag wins.",
      completed: true,
      at: at(2),
    },
  },
  {
    kind: "tool",
    tool: {
      id: "t1",
      kind: "search",
      title: "addWorktree",
      status: "completed",
      input: { pattern: "addWorktree(" },
      output: "packages/core/src/Workspace.ts:214",
      startedAt: at(4),
      completedAt: at(4.2),
    },
  },
  {
    kind: "tool",
    tool: {
      id: "t2",
      kind: "read",
      title: "Read Workspace.ts",
      status: "completed",
      locations: [{ path: "packages/core/src/Workspace.ts" }],
      startedAt: at(5),
      completedAt: at(5.1),
    },
  },
  {
    kind: "message",
    message: {
      id: "m1",
      text: "Git resolves `v2` to the tag. I'll ask for the branch by its full name.",
      completed: true,
      at: at(9),
    },
  },
  { kind: "plan", plan: { steps: steps(2), updatedAt: at(10) } },
  {
    kind: "tool",
    tool: {
      id: "t3",
      kind: "edit",
      title: "Edit Workspace.ts",
      status: "completed",
      diffs: [{ path: "packages/core/src/Workspace.ts", oldText: before, newText: after }],
      startedAt: at(14),
      completedAt: at(14.3),
    },
  },
  {
    kind: "request",
    request: {
      id: "q1",
      kind: "approval",
      status: "resolved",
      payload: {
        id: "p1",
        kind: "execute",
        title: "vp test workspace",
        input: { command: "vp test workspace" },
        allowAlways: true,
      },
      response: { outcome: "allow_once" },
      openedAt: at(16),
      resolvedAt: at(20),
    },
  },
  {
    kind: "tool",
    tool: {
      id: "t4",
      kind: "execute",
      title: "vp test workspace",
      status: "completed",
      input: { command: "vp test workspace" },
      output: "Test Files  1 passed (1)\n     Tests  41 passed (41)",
      startedAt: at(21),
      completedAt: at(29),
    },
  },
  { kind: "message", message: { id: "m2", text: answer, completed: true, at: at(41) } },
];

const run: TimelineRun = {
  run: "run_1",
  state: "succeeded",
  agent: "claude",
  model: "claude/claude-opus-5-5",
  effort: "High",
  prompt: "A worktree for v2 starts from the tag, not the branch. Fix it.",
  items: items.map((item) =>
    item.kind === "plan" ? { kind: "plan", plan: { steps: steps(3), updatedAt: at(40) } } : item,
  ),
  text: answer,
  usage: { totalTokens: 48_200, cost: { amount: 0.31, currency: "USD" } },
  createdAt: at(0),
  completedAt: at(42),
};

const asking: TimelineRun = {
  ...run,
  state: "running",
  completedAt: undefined,
  items: items
    .slice(0, 7)
    .map((item) =>
      item.kind === "request"
        ? { kind: "request", request: { ...item.request, status: "open", response: undefined } }
        : item,
    ),
};

const Finished = () => <NestRun run={run} modelName={() => "Opus 5.5"} />;

/** The same run one item at a time, as `applyEvent` would grow it. */
function Live() {
  const [{ count, since }, setState] = useState(() => ({ count: 1, since: Date.now() }));
  useEffect(() => {
    const timer = setInterval(
      () =>
        setState((was) =>
          was.count < items.length + 2
            ? { ...was, count: was.count + 1 }
            : { count: 1, since: Date.now() },
        ),
      1500,
    );
    return () => clearInterval(timer);
  }, []);
  const done = count > items.length;
  return (
    <div className="min-h-[38rem]">
      <NestRun
        run={
          done
            ? run
            : {
                ...run,
                state: "running",
                createdAt: new Date(since).toISOString(),
                items: items.slice(0, count),
              }
        }
        modelName={() => "Opus 5.5"}
      />
    </div>
  );
}

const WaitingForApproval = () => <NestRun run={asking} modelName={() => "Opus 5.5"} />;

export default { Finished, "Waiting for approval": WaitingForApproval, Live };
