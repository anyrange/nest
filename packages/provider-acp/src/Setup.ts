// What is wrong with how a person sets up Claude Code or Codex, before it is kept: the same things
// each would say when it is asked what it is.
import { codexHomes } from "./Acp.ts";
import * as CodexHome from "./CodexHome.ts";
import * as LaunchArgs from "./LaunchArgs.ts";

export const claude = ({ args = [] }: { readonly args?: ReadonlyArray<string> | undefined }) =>
  LaunchArgs.claudeProblem(args);

export const codex = (settings: {
  readonly args?: ReadonlyArray<string> | undefined;
  readonly home?: string | undefined;
  readonly accountHome?: string | undefined;
}) => {
  const homes = codexHomes({ homeDir: settings.home, accountHomeDir: settings.accountHome });
  return (
    LaunchArgs.codexProblem(settings.args ?? []) ??
    (homes === undefined ? undefined : CodexHome.problem(homes))
  );
};
