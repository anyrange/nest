import { CodeBlock } from "@/components/nestcn/code-block";

const short = `const result = await nest.run({
  message: "Summarize README.md in three lines.",
  model: { provider: "claude", model: "claude-opus-5-6" },
});`;

const long = Array.from(
  { length: 60 },
  (_, index) => `export const step${index + 1} = async () => run("step-${index + 1}");`,
).join("\n");

const Named = () => <CodeBlock name="summarize.ts" code={short} />;
const Bare = () => <CodeBlock code="npx shadcn@latest add anyrange/nest/code-block" />;
const Long = () => <CodeBlock name="steps.ts" code={long} maxLines={10} />;

export default { Named, Bare, "A long one folds": Long };
