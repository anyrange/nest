import { useState } from "react";

import { Approval, ApprovalOutcome } from "@/components/nestcn/approval";
import type { ApprovalDecision } from "@/components/nestcn/approval";
import { EditDiff } from "@/components/nestcn/diff";
import { Terminal } from "@/components/nestcn/terminal";

function Command() {
  const [decision, setDecision] = useState<ApprovalDecision>();
  return decision === undefined ? (
    <Approval
      title="Run a command"
      reason="Publishing needs the tag on the remote first."
      allowAlways="git push in this project"
      onDecide={setDecision}
    >
      <Terminal command="git push origin v0.11.0" />
    </Approval>
  ) : (
    <button type="button" onClick={() => setDecision(undefined)} className="w-full text-left">
      <ApprovalOutcome outcome={decision} title="git push origin v0.11.0" />
    </button>
  );
}

function Edit() {
  const [decision, setDecision] = useState<ApprovalDecision>();
  return decision === undefined ? (
    <Approval title="Edit a file outside the workspace" onDecide={setDecision}>
      <EditDiff
        path="~/.config/nest/config.json"
        before={`{\n  "model": "sonnet"\n}`}
        after={`{\n  "model": "opus"\n}`}
      />
    </Approval>
  ) : (
    <ApprovalOutcome outcome={decision} title="~/.config/nest/config.json" />
  );
}

const Outcomes = () => (
  <div className="flex flex-col gap-2">
    <ApprovalOutcome outcome="allow_once" title="pnpm install" />
    <ApprovalOutcome outcome="allow_always" by="the project's policy" title="pnpm test" />
    <ApprovalOutcome outcome="reject" title="rm -rf ~/Library/Caches" />
    <ApprovalOutcome outcome="cancelled" title="git push --force" />
  </div>
);

export default { "A command": Command, "An edit": Edit, "What became of it": Outcomes };
