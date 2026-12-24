// The programs of the built-in kinds of provider (Claude Code, Codex, Antigravity, Pi): the newest version
// there is, and how one is put on this machine or brought to it. One that is not there is installed as its
// maker says to; one that is there is updated by what installed it, which its path tells. Loaded
// when a page or a person first asks for it.
import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Program } from "@nest/core/Providers";

export interface Tool {
  readonly label: string;
  /** Its program's name on the `PATH`. */
  readonly binary: string;
  /** Its npm package. */
  readonly npm?: string | undefined;
  /** Where its maker says which version is the newest, for one that is not on npm. */
  readonly manifest?: string | undefined;
  /** What its maker has a person run to install it, in a shell: on Windows, in PowerShell. */
  readonly script?: { readonly posix: string; readonly windows: string } | undefined;
  /** Where its maker's own script puts it, which has an `update` of its own. */
  readonly native?: RegExp | undefined;
}

export const TOOLS: Readonly<Record<"claude" | "codex" | "antigravity" | "pi", Tool>> = {
  claude: {
    label: "Claude Code",
    binary: "claude",
    npm: "@anthropic-ai/claude-code",
    script: {
      posix: "curl -fsSL https://claude.ai/install.sh | bash",
      windows: "irm https://claude.ai/install.ps1 | iex",
    },
    native: /\/\.local\/share\/claude\/|\/claude\/versions\/|\/\.local\/bin\/claude\.exe$/,
  },
  codex: {
    label: "Codex",
    binary: "codex",
    npm: "@openai/codex",
    script: {
      posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
      windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
    },
    native: /\/\.codex\/packages\/standalone\//,
  },
  antigravity: {
    label: "Antigravity",
    binary: "agy",
    manifest: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${
      process.platform === "win32" ? "windows" : process.platform
    }_${process.arch === "x64" ? "amd64" : process.arch}.json`,
    script: {
      posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      windows: "irm https://antigravity.google/cli/install.ps1 | iex",
    },
    native: /\/\.local\/bin\/agy$|\/agy\/bin\/agy\.exe$/,
  },
  pi: { label: "Pi", binary: "pi", npm: "@earendil-works/pi-coding-agent" },
};

/** A program to run, with its arguments: never by a shell but where the maker's script is one. */
export interface Step {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const isWindows = process.platform === "win32";

const runnable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Where a program is: a path, or a name on the `PATH` or in `~/.local/bin`, where scripts put it. */
export const locate = (command: string): string | undefined => {
  if (command.includes("/") || command.includes("\\")) {
    const path = command.startsWith("~/") ? join(homedir(), command.slice(2)) : command;
    return runnable(path) ? path : undefined;
  }
  const names = isWindows ? [`${command}.exe`, `${command}.cmd`, command] : [command];
  return [...(process.env["PATH"] ?? "").split(delimiter), join(homedir(), ".local", "bin")]
    .filter((dir) => dir !== "")
    .flatMap((dir) => names.map((name) => join(dir, name)))
    .find(runnable);
};

/** A path a program is told by: what it links to, and what a package manager's small script runs. */
const originOf = (path: string): string => {
  const real = realpathSync(path).replaceAll("\\", "/");
  try {
    const text = readFileSync(real, { encoding: "utf8" });
    // pnpm and npm on Windows put a script there, which names the file it runs.
    const [target] =
      text.length < 8192
        ? (/[^\s"']*node_modules\/[^\s"']+/.exec(text.replaceAll("\\", "/")) ?? [])
        : [];
    return target === undefined ? real : `${real}\n${target}`;
  } catch {
    return real;
  }
};

/** What Homebrew installed, and the name it has it by. */
const BREWED = /\/(Cellar|Caskroom)\/([^/]+)\//;

/** How a program at `origin` is brought to its newest version, by what put it there. */
export const updateOf = (tool: Tool, path: string, origin: string): Step | undefined => {
  if (tool.native?.test(origin) === true) {
    return { command: path, args: ["update"] };
  }
  const brewed = BREWED.exec(origin);
  if (brewed !== null) {
    const [, kind, name = ""] = brewed;
    return {
      command: "brew",
      args: ["upgrade", ...(kind === "Caskroom" ? ["--cask"] : []), name],
    };
  }
  if (tool.npm === undefined || !origin.includes(`node_modules/${tool.npm}/`)) {
    return undefined;
  }
  const latest = `${tool.npm}@latest`;
  if (/\/pnpm\//.test(origin)) {
    return { command: "pnpm", args: ["add", "--global", latest] };
  }
  if (/\/\.bun\//.test(origin)) {
    return { command: "bun", args: ["add", "--global", latest] };
  }
  // In a project's own dependencies it is the project's to change.
  return /\/lib\/node_modules\/|\/npm\/node_modules\//.test(origin)
    ? { command: "npm", args: ["install", "--global", latest] }
    : undefined;
};

/** How a program that is not there is installed: as its maker says to, else by npm. */
export const installOf = (tool: Tool): Step =>
  tool.script === undefined
    ? { command: "npm", args: ["install", "--global", `${tool.npm}@latest`] }
    : isWindows
      ? {
          command: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", tool.script.windows],
        }
      : { command: "/bin/sh", args: ["-c", tool.script.posix] };

const TIMEOUT = 10 * 60_000;
const run = promisify(execFile);

/** npm's answer of a package, and a maker's manifest. */
const Latest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const Brew = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.optional(Schema.String),
    versions: Schema.optional(Schema.Struct({ stable: Schema.optional(Schema.String) })),
  }),
);

export interface Host {
  /** Runs a step; rejects when it fails. */
  readonly run: (step: Step) => Promise<void>;
  /** The body at an address; `undefined` when there is none to be had. */
  readonly read: (url: string) => Promise<string | undefined>;
}

const host: Host = {
  run: async ({ command, args }) => {
    await run(locate(command) ?? command, [...args], {
      timeout: TIMEOUT,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      // Away from any project, whose own settings would change what a package manager does.
      cwd: homedir(),
      env: { ...process.env, CI: "1" },
    });
  },
  read: async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  },
};

/** What a person types for a program: its name where a terminal finds this one by it, or its path. */
const typed = (binary: string, path: string): string => {
  const onPath = (process.env["PATH"] ?? "").split(delimiter).filter((dir) => dir !== "");
  const first = onPath
    .flatMap((dir) =>
      (isWindows ? [`${binary}.exe`, `${binary}.cmd`, binary] : [binary]).map((name) =>
        join(dir, name),
      ),
    )
    .find(runnable);
  return first === path ? binary : /^[\w@%+=:,./~\\-]+$/.test(path) ? path : `"${path}"`;
};

/** A step as a person runs it in a terminal; `path` is where the program is, if it is there. */
export const shownOf = (tool: Tool, step: Step, path: string | undefined): string =>
  path === undefined && tool.script !== undefined
    ? isWindows
      ? tool.script.windows
      : tool.script.posix
    : [step.command === path ? typed(tool.binary, path) : step.command, ...step.args].join(" ");

/** The program of a kind, for `KindDefinition.program`. */
export const program = (tool: Tool, { run: act, read }: Host = host): Program => ({
  latest: async (command) => {
    const path = locate(command ?? tool.binary);
    const origin = path === undefined ? "" : originOf(path);
    // One that cannot be brought up to date from here is not said to be old.
    if (path !== undefined && updateOf(tool, path, origin) === undefined) {
      return undefined;
    }
    const brewed = BREWED.exec(origin);
    if (brewed !== null) {
      // Homebrew has a version some time after its maker does.
      const [, kind, name = ""] = brewed;
      const address = `https://formulae.brew.sh/api/${kind === "Caskroom" ? "cask" : "formula"}/${name}.json`;
      const found = Schema.decodeUnknownOption(Brew)(await read(address));
      return Option.isNone(found)
        ? undefined
        : (found.value.version ?? found.value.versions?.stable);
    }
    const body = await read(
      tool.manifest ?? `https://registry.npmjs.org/${tool.npm?.replace("/", "%2f")}/latest`,
    );
    return Option.getOrUndefined(
      Option.map(Schema.decodeUnknownOption(Latest)(body), ({ version }) => version),
    );
  },
  manual: async (command) => {
    const path = locate(command ?? tool.binary);
    if (path === undefined && command !== undefined) {
      return undefined;
    }
    const step = path === undefined ? installOf(tool) : updateOf(tool, path, originOf(path));
    return step === undefined ? undefined : shownOf(tool, step, path);
  },
  install: async (command) => {
    const path = locate(command ?? tool.binary);
    if (path === undefined && command !== undefined) {
      throw new Error(
        `There is no program at ${command}: change the command, or empty it to use the usual one.`,
      );
    }
    const step = path === undefined ? installOf(tool) : updateOf(tool, path, originOf(path));
    if (step === undefined) {
      throw new Error(
        `${tool.label} was not installed in a way Nest knows. Update it the way it was installed: ${path ?? ""}`,
      );
    }
    try {
      await act(step);
    } catch (error) {
      throw new Error(
        `${tool.label} could not be ${path === undefined ? "installed" : "updated"}. Run it yourself to see why: ${shownOf(tool, step, path)}`,
        { cause: error },
      );
    }
    if (locate(command ?? tool.binary) === undefined) {
      throw new Error(`${tool.label} was installed, and Nest cannot find it. Give its command.`);
    }
  },
});
