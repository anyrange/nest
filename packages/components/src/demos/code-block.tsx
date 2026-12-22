import { CodeBlock } from "@/components/nest/code-block";

const short = `const run = await nest.dispatch({
  model: "claude/claude-opus-5-5",
  message: "Summarize README.md in three lines.",
});`;

const long = Array.from(
  { length: 60 },
  (_, index) => `export const step${index + 1} = async () => run("step-${index + 1}");`,
).join("\n");

const Named = () => <CodeBlock name="dispatch.ts" code={short} />;
const Bare = () => <CodeBlock code="pnpm add @anyrange/nest" />;
const Long = () => <CodeBlock name="steps.ts" code={long} maxLines={10} />;

export default { Named, Bare, "A long one folds": Long };
