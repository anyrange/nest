// What the presets share: where their programs are on this machine, and what they say of them.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import * as Predicate from "effect/Predicate";

import type { Discovery, ModelSetting } from "@nest/core/Harness";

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

/** Faster answers from the same model, as a setting: what an adapter's fast mode option sets. */
export const FAST_MODE: ModelSetting = {
  id: "fastMode",
  label: "Fast mode",
  kind: "boolean",
  role: "speed",
  values: [],
};

/** What a program that is there says of itself when it cannot be used, which `message` tells. */
export const notUsable = (message: string, version?: string): Discovery => ({
  installed: true,
  ...(version === undefined ? {} : { version }),
  auth: "unknown",
  unavailable: { reason: "failed", message },
  models: [],
  source: "none",
});

/** The code of a failure of the disk, for the end of a sentence: ` (EACCES)`. */
export const codeOf = (error: unknown): string =>
  Predicate.hasProperty(error, "code") && Predicate.isString(error.code) ? ` (${error.code})` : "";
