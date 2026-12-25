// The arguments a person has their `claude` or `codex` started with. Neither is started by Nest
// for a session: its adapter does that, and takes no arguments for it on its command line. Claude
// Code's takes them in a session's `_meta`; Codex's runs the program `CODEX_PATH` names, so that is
// a script which adds them. What would keep Nest from talking to the program, or have it decide
// what a run does (its access, its model, its session), is refused.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";

import { codeOf } from "./Paths.ts";

const THE_RUN = "each run says that itself";
const THE_PROTOCOL = "Nest talks to it another way";
const ACCESS = "the access of a run decides that";

/** Claude Code's flags that are not a person's to give here, and why. */
const CLAUDE_REFUSED: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    [
      "add-dir",
      "allow-dangerously-skip-permissions",
      "allowed-tools",
      "allowedTools",
      "dangerously-skip-permissions",
      "disallowed-tools",
      "disallowedTools",
      "managed-settings",
      "mcp-config",
      "permission-mode",
      "permission-prompt-tool",
      "permission-prompts",
      "setting-sources",
      "settings",
      "strict-mcp-config",
      "tools",
    ].map((flag) => [flag, ACCESS]),
  ),
  ...Object.fromEntries(
    [
      "background",
      "bg",
      "cloud",
      "continue",
      "desktop",
      "environment",
      "fork-session",
      "from-pr",
      "json-schema",
      "model",
      "no-session-persistence",
      "remote-control",
      "resume",
      "session-id",
      "teleport",
      "tmux",
      "worktree",
    ].map((flag) => [flag, THE_RUN]),
  ),
  ...Object.fromEntries(
    [
      "help",
      "include-partial-messages",
      "initialize-fields",
      "input-format",
      "output-format",
      "print",
      "replay-user-messages",
      "sdk-url",
      "verbose",
      "version",
    ].map((flag) => [flag, THE_PROTOCOL]),
  ),
};

const refused = (label: string, arg: string, why: string) =>
  `${label} cannot be started with ${arg}: ${why}.`;

/**
 * Claude Code's arguments, each flag with its value in one (`--plugin-dir=/a`), so that a flag may
 * be there twice; or, in `problem`, why it cannot have them.
 */
const claudeFlags = (
  args: ReadonlyArray<string>,
): { readonly flags: ReadonlyArray<string>; readonly problem?: string } => {
  const flags: Array<string> = [];
  /** The flag the last argument was, or was a value of: it may take one more. */
  let name: string | undefined;
  let isBare = false;
  for (const arg of args) {
    if (!arg.startsWith("-")) {
      if (name === undefined) {
        // Not said which: a value may be anyone's secret, and this is read in the catalog.
        return {
          flags,
          problem: "Claude Code's launch arguments are flags, each with its values.",
        };
      }
      if (isBare) {
        flags.pop();
      }
      flags.push(`${name}=${arg}`);
      isBare = false;
      continue;
    }
    if (!/^--[A-Za-z]/.test(arg)) {
      return {
        flags,
        problem: refused("Claude Code", arg.slice(0, 2), "write the flag's long name, --flag"),
      };
    }
    const [flag = "", value] = arg.slice(2).split("=", 2);
    const why = Object.hasOwn(CLAUDE_REFUSED, flag) ? CLAUDE_REFUSED[flag] : undefined;
    if (why !== undefined) {
      return { flags, problem: refused("Claude Code", `--${flag}`, why) };
    }
    flags.push(arg);
    name = value === undefined ? `--${flag}` : undefined;
    isBare = value === undefined;
  }
  return { flags };
};

/** What is wrong with the arguments a person gives Claude Code. */
export const claudeProblem = (args: ReadonlyArray<string>): string | undefined =>
  claudeFlags(args).problem;

/** Them as its own command line has them. */
export const claudeArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  claudeFlags(args).flags;

/** Them as the `extraArgs` of the Agent SDK, by names without their dashes. */
export const claudeExtra = (args: ReadonlyArray<string>): Readonly<Record<string, null>> =>
  Object.fromEntries(claudeArgs(args).map((flag) => [flag.slice(2), null]));

/** What is wrong with the arguments a person gives Codex, which are its app-server's. */
export const codexProblem = (args: ReadonlyArray<string>): string | undefined => {
  for (const arg of args) {
    const flag = arg.split("=", 1)[0] ?? "";
    if (/^(?:--(?:listen|stdio|ws-.*|help|version)|-h|-V)$/.test(flag)) {
      return refused("Codex", flag, THE_PROTOCOL);
    }
    if (/^--(?:dangerously-.*|sandbox|ask-for-approval)$|^-[sa]$/.test(flag)) {
      return refused("Codex", flag, ACCESS);
    }
  }
  return args[0]?.startsWith("-") === false
    ? "Codex's launch arguments start with a flag, such as -c."
    : undefined;
};

/** Whether a program can be given arguments by a script that stands for it. */
export const canWrap = process.platform !== "win32";

const quoted = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

/**
 * A program that is `command` with `args` after those it is given. It goes with the scope; `ensure`
 * makes it again where the system cleared its temporary files away, or says why it cannot.
 */
export const wrapper = (command: string, args: ReadonlyArray<string>) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "nest-codex-"))),
      (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
    ),
    (directory) => {
      const program = join(directory, "codex");
      const ensure = (): string | undefined => {
        if (existsSync(program)) {
          return undefined;
        }
        try {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(
            program,
            `#!/bin/sh\nexec ${quoted(command)} "$@" ${args.map(quoted).join(" ")}\n`,
          );
          chmodSync(program, 0o700);
          return undefined;
        } catch (error) {
          return `The script that gives Codex its launch arguments could not be written to ${directory}${codeOf(error)}.`;
        }
      };
      return { program, ensure };
    },
  );
