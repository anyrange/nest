import { PullRequest, PullRequestChip } from "@/components/nestcn/pull-request";
import { Button } from "@/components/ui/button";

const href = "https://github.com/anyrange/nest/pull/18";

const Card = () => (
  <div className="flex flex-col gap-3">
    <PullRequest
      number={18}
      title="A name a branch and a tag share starts a worktree from the branch"
      state="open"
      href={href}
      repository="anyrange/nest"
      branch="fix/worktree-ref"
      additions={86}
      deletions={12}
      checks={{ passed: 5, failed: 0, running: 2 }}
      review="Approved"
      actions={
        <Button size="sm" variant="outline">
          Merge when green
        </Button>
      }
    />
    <PullRequest
      number={19}
      title="Move CI to the new runner"
      state="draft"
      repository="anyrange/nest"
      branch="ci/runner"
      checks={{ passed: 4, failed: 1, running: 0 }}
    />
  </div>
);

const Chips = () => (
  <div className="flex flex-wrap gap-2">
    <PullRequestChip number={18} state="open" href={href} />
    <PullRequestChip number={19} state="draft" />
    <PullRequestChip number={17} state="merged" />
    <PullRequestChip number={12} state="closed" />
  </div>
);

export default { "With its checks": Card, "As a chip": Chips };
