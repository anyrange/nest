import { Step, Steps } from "@/components/nestcn/steps";

const Setup = () => (
  <Steps>
    <Step status="done" title="Cut a worktree from main" durationMs={420} />
    <Step status="done" title="Copied 2 files git ignores" durationMs={12} />
    <Step status="running" title="Installing packages" />
    <Step status="pending" title="Run setup.sh" />
  </Steps>
);

const Failed = () => (
  <Steps>
    <Step status="done" title="Cut a worktree from main" durationMs={390} />
    <Step status="skipped" title="No files to copy" />
    <Step status="failed" title="Install packages" durationMs={3120}>
      <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-5">
        {'ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile"'}
      </pre>
    </Step>
  </Steps>
);

export default { "Setting up a worktree": Setup, "One that failed": Failed };
