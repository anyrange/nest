// Where the programs the presets run are on this machine.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** An executable on the PATH, or in `~/.local/bin` where Claude Code installs itself. */
export const onPath = (name: string): string | undefined =>
  [...(process.env["PATH"] ?? "").split(delimiter), join(homedir(), ".local", "bin")]
    .values()
    .filter((dir) => dir !== "")
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path));

/** Whether a command can be found: a path that exists, or a name on the PATH. */
export const findable = (command: string): boolean =>
  command.includes("/") || command.includes("\\")
    ? existsSync(command)
    : onPath(command) !== undefined;

/** A reasoning effort's label, as the harnesses show it: `Low`, `Extra high`. */
export const effortLabel = (effort: string): string =>
  effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
