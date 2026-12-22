import { FileTextIcon } from "lucide-react";

import { ThreadMessage, UserMessage } from "@/components/nestcn/message";

const Short = () => (
  <UserMessage>A worktree for v2 starts from the tag, not the branch. Can you fix it?</UserMessage>
);

const long = `Here is what I know so far.

We cut v2 as a branch in March and tagged v2 on the release commit in June. Since then, dispatching with branch: "v2" gives a worktree at the June commit, and every fix on the branch is missing from it.

It reproduces with plain git: git worktree add ../x v2 picks the tag. The docs say a short name resolves to the tag first.

What I want:
1. A name a branch and a tag share starts from the branch.
2. A name only a tag has keeps working.
3. A test for both.

Do not change how a commit id is read. Do not add an option for it either, nobody will find it.

If the remote has the branch and the local clone does not, fetch it first, as it does today.`;

const Long = () => <UserMessage>{long}</UserMessage>;

const Steered = () => (
  <UserMessage steered>Keep the tag-only case working too, please.</UserMessage>
);

const WithFile = () => (
  <UserMessage
    note="Sam, 10:42"
    attachments={
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-secondary px-2.5 py-1.5 text-xs">
        <FileTextIcon className="size-3.5 text-muted-foreground" />
        trace.log
      </span>
    }
  >
    The log from the failed run is attached.
  </UserMessage>
);

const FromThread = () => (
  <ThreadMessage
    from="Fix worktree branch names"
    text={`Check that the fix holds on Windows.\n\nRun the workspace tests on the win32 runner and report any path that has a backslash in it. Change nothing.`}
  />
);

export default {
  "From a person": Short,
  "A long one folds": Long,
  "Sent while it worked": Steered,
  "With a file and a note": WithFile,
  "From another thread's agent": FromThread,
};
