import { useState } from "react";

import { LimitPause, Notice } from "@/components/nestcn/notice";
import { Button } from "@/components/ui/button";

const Problem = () => (
  <Notice
    tone="problem"
    title="Claude Code is not signed in"
    actions={
      <Button size="sm" variant="outline">
        Sign in
      </Button>
    }
  >
    Run claude in a terminal and sign in, then send the message again.
  </Notice>
);

const Note = () => (
  <Notice title="Answered by GPT-6.3 Astra">
    Opus 5.6 was tried first and was at its weekly limit.
  </Notice>
);

const Warning = () => (
  <Notice tone="warning" title="The setup script failed">
    The worktree is ready, but its packages may be missing.
  </Notice>
);

function Paused() {
  const [at] = useState(() => Date.now() + 47 * 60_000);
  return (
    <LimitPause
      limit="Claude's session limit"
      resetsAt={at}
      actions={
        <Button size="sm" variant="outline">
          Use another model
        </Button>
      }
    />
  );
}

export default {
  "Something to fix": Problem,
  "Waiting out a limit": Paused,
  "Worth knowing": Note,
  "It went on anyway": Warning,
};
