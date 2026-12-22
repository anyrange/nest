import { Highlight } from "@/components/nest/highlight";

const code = `import { createNest } from "@anyrange/nest";

const nest = createNest();
const run = await nest.dispatch({ message: "Fix the flaky test" });

console.log(await run.text()); // the answer`;

const TypeScript = () => (
  <pre className="overflow-x-auto font-mono text-xs leading-5">
    <Highlight code={code} lang="ts" />
  </pre>
);

export default { TypeScript };
