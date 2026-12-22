import { PullRequestStack, PullRequestStackChip } from "@/components/nestcn/pull-request-stack";
import type { StackedPullRequest } from "@/components/nestcn/pull-request-stack";

const href = "https://github.com/anyrange/nest/pulls";

export const stack: ReadonlyArray<StackedPullRequest> = [
  { number: 41, title: "feat(core): give each run its own data", state: "merged", href },
  { number: 42, title: "feat(core): find runs without reading them all", state: "open", href },
  {
    number: 43,
    title: "refactor(http): page through runs by their cursor",
    state: "open",
    failing: true,
    href,
  },
  { number: 44, title: "docs: the shape of a run's page", state: "draft", href },
];

const List = () => (
  <div className="max-w-80 rounded-xl border border-border p-1.5">
    <PullRequestStack pulls={stack} />
  </div>
);

const Chip = () => (
  <div className="flex gap-4">
    <PullRequestStackChip pulls={stack} />
    <PullRequestStackChip pulls={stack.slice(0, 2)} title="From this thread" />
  </div>
);

export default { "A stack": List, "As a count": Chip };
