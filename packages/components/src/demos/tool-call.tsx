import { ToolCall } from "@/components/nestcn/tool-call";

function Statuses() {
  return (
    <div className="flex flex-col">
      <ToolCall kind="read" title="Read" target="packages/core/src/Workspace.ts" durationMs={38} />
      <ToolCall kind="search" title="Searched for" target="resolveBranch(" durationMs={112} />
      <ToolCall
        kind="edit"
        title="Edited"
        target="packages/core/src/Workspace.ts"
        durationMs={64}
        meta={
          <span>
            <span className="text-success-foreground">+12</span>{" "}
            <span className="text-destructive">−3</span>
          </span>
        }
      />
      <ToolCall
        kind="execute"
        title="Ran"
        target="pnpm typecheck"
        status="failed"
        durationMs={8420}
      >
        <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-relaxed">
          {
            "src/Workspace.ts(214,9): error TS2322\nType 'string | undefined' is not assignable to type 'string'."
          }
        </pre>
      </ToolCall>
      <ToolCall kind="execute" title="Running" target="pnpm test workspace" status="running" />
    </div>
  );
}

function Kinds() {
  return (
    <div className="flex flex-col">
      <ToolCall
        kind="fetch"
        title="Opened"
        target="https://git-scm.com/docs/git-worktree"
        durationMs={640}
      />
      <ToolCall kind="move" title="Moved" target="src/tree.ts → src/worktree.ts" durationMs={12} />
      <ToolCall kind="delete" title="Deleted" target="src/old/branch.ts" durationMs={9} />
      <ToolCall
        kind="other"
        title="Started a thread"
        target="Check the Windows paths"
        durationMs={210}
      />
    </div>
  );
}

export default { "How it went": Statuses, "Every kind": Kinds };
