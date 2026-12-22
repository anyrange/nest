import { Highlight } from "@/components/nestcn/highlight";

const code = `const queue: Array<Job> = [];

export const next = async (signal: AbortSignal) => {
  const job = queue.shift() ?? (await waitForJob(signal));
  return { ...job, startedAt: Date.now() }; // taken once
};`;

const TypeScript = () => (
  <pre className="overflow-x-auto font-mono text-xs leading-5">
    <Highlight code={code} lang="ts" />
  </pre>
);

export default { TypeScript };
