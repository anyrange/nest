import { Citation, Sources } from "@/components/nestcn/citation";
import type { Source } from "@/components/nestcn/citation";

const revisions: Source = {
  id: "1",
  title: "gitrevisions: specifying revisions and ranges",
  url: "https://git-scm.com/docs/gitrevisions",
  quote: "refs/tags/<refname> if it exists; otherwise, refs/heads/<refname> if it exists.",
};
const worktree: Source = {
  id: "2",
  title: "git-worktree documentation",
  url: "https://git-scm.com/docs/git-worktree",
  quote: "Create a worktree at <path> and checkout <commit-ish> into it.",
};
const file: Source = {
  id: "3",
  title: "packages/core/src/Workspace.ts, line 214",
  quote: 'await git("worktree", "add", path, base);',
};

const Text = () => (
  <p className="text-sm leading-relaxed">
    Git looks for a tag before a branch when a name is short.
    <Citation number={1} source={revisions} /> A worktree takes any commit-ish, so the tag is what
    it checks out,
    <Citation number={2} source={worktree} /> and the name is passed as it was given.
    <Citation number={3} source={file} />
  </p>
);

const List = () => <Sources sources={[revisions, worktree, file]} />;

export default { "In a sentence": Text, "Under an answer": List };
