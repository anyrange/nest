import { useState } from "react";

import { Conversation } from "@/components/nestcn/conversation";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { UserMessage } from "@/components/nestcn/message";
import { useSmoothText } from "@/components/nestcn/streaming-text";

import { useStep } from "./use-step";

const answer = `A worktree starts from whatever git makes of the name it is given. When a branch and a tag share one, git takes the tag and only warns, so a thread asked for the branch works on last month's release.

The fix is to ask for the branch by its full name first, and to fall back to the short one when there is no such branch. Commits and tags on their own go through as they did.

I added a test that makes both, a branch and a tag of one name, and checks which commit the worktree has. It fails on main and passes here.`;

function Growing() {
  const step = useStep(9, 1800);
  const text = answer.slice(0, Math.round((answer.length * Math.min(step + 1, 6)) / 6));
  return <p className="text-sm leading-relaxed whitespace-pre-wrap">{useSmoothText(text, true)}</p>;
}

function Following() {
  const [round] = useState(0);
  return (
    <Conversation
      key={round}
      className="h-80 rounded-xl border border-border"
      contentClassName="p-4"
    >
      <UserMessage>Why did the worktree start from the tag and not the branch?</UserMessage>
      <p className="text-sm leading-relaxed">
        Because both are called v2. Let me look at how the name is resolved.
      </p>
      <UserMessage>Fix it, with a test.</UserMessage>
      <Growing />
    </Conversation>
  );
}

const Opened = () => (
  <Conversation
    startAt="top"
    className="h-80 rounded-xl border border-border"
    contentClassName="p-4"
  >
    <UserMessage>Why did the worktree start from the tag and not the branch?</UserMessage>
    <p className="text-sm leading-relaxed whitespace-pre-wrap">{answer}</p>
    <Fold>
      <FoldTrigger className="text-sm text-muted-foreground">
        Searched for resolveBranch
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="pt-2 text-sm leading-relaxed whitespace-pre-wrap">
        {answer}
      </FoldContent>
    </Fold>
  </Conversation>
);

export default {
  "Scroll up while it writes": Following,
  "Starts at the top, and stays when something opens": Opened,
};
