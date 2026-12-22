import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";

const One = () => (
  <Fold>
    <FoldTrigger>
      What the agent was told <FoldChevron />
    </FoldTrigger>
    <FoldContent className="pt-1 leading-relaxed text-muted-foreground">
      Read AGENTS.md first. Make the smallest change that solves the task, prove it with a test, and
      say what you left out.
    </FoldContent>
  </Fold>
);

export default { "One line": One };
