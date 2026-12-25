// Skills: folders with a `SKILL.md` whose front matter names the skill and says when to use it.
// Nest copies nothing into the workspace, which is somebody's repository: it tells the agent
// where each skill is, and the agent reads it with its own file tools when it needs it. A
// harness that takes skill folders itself (Pi's `--skill`) gets them instead of the listing.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Yaml from "effect/encoding/Yaml";

import type { Skill } from "./Agent.ts";

/**
 * - `not_found`: the path is neither a skill's folder nor a directory of them.
 * - `no_description`: its `SKILL.md` has no `description` in its front matter.
 * - `unreadable`: it could not be read.
 */
export class SkillError extends Schema.TaggedError<SkillError>()("SkillError", {
  path: Schema.String,
  reason: Schema.Literals(["not_found", "no_description", "unreadable"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not_found":
        return `${this.path} is not a skill (a folder with a SKILL.md) nor a directory of skills.`;
      case "no_description":
        return `${this.path}/SKILL.md has no description in its front matter.`;
      default:
        return `${this.path} could not be read.`;
    }
  }
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/** A field of a `SKILL.md`'s front matter, or `undefined` for one that is not there, or is empty. */
type Field = (key: string) => string | undefined;

/**
 * The front matter of a `SKILL.md`, which is YAML. Many in use are not quite, as with a
 * description that has a `: ` and no quotes: those are read by line, each `key: value`.
 */
const frontMatter = (text: string): Field => {
  const block = FRONT_MATTER.exec(text)?.[1] ?? "";
  const parsed = Yaml.parse(block);
  return (key) => {
    const value: unknown = Result.isSuccess(parsed)
      ? Predicate.hasProperty(parsed.success, key)
        ? parsed.success[key]
        : undefined
      : new RegExp(`^${key}:(.*)$`, "m").exec(block)?.[1];
    return value === undefined || value === null ? undefined : String(value).trim() || undefined;
  };
};

const unreadable = (at: string) => (cause: unknown) =>
  new SkillError({ path: at, reason: "unreadable", cause });

/** The skills an agent's entries name: each a skill, a skill's folder or a directory of them. */
export const resolve = Effect.fnUntraced(function* (
  entries: ReadonlyArray<string | Skill>,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const one = Effect.fnUntraced(function* (folder: string) {
    const text = yield* fs
      .readFileString(path.join(folder, "SKILL.md"))
      .pipe(Effect.mapError(unreadable(folder)));
    const field = frontMatter(text);
    const description = field("description");
    if (description === undefined) {
      return yield* new SkillError({ path: folder, reason: "no_description" });
    }
    return { name: field("name") ?? path.basename(folder), description, path: folder };
  });

  const skills: Array<Skill> = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      skills.push({ ...entry, path: path.resolve(root, entry.path) });
      continue;
    }
    const at = path.resolve(root, entry);
    const exists = (file: string) => fs.exists(file).pipe(Effect.mapError(unreadable(at)));
    if (yield* exists(path.join(at, "SKILL.md"))) {
      skills.push(yield* one(at));
      continue;
    }
    if (!(yield* exists(at))) {
      return yield* new SkillError({ path: at, reason: "not_found" });
    }
    const names = (yield* fs.readDirectory(at).pipe(Effect.mapError(unreadable(at)))).toSorted();
    const found: Array<Skill> = [];
    for (const name of names) {
      const folder = path.join(at, name);
      // A plain file beside the folders (a README.md, a .DS_Store) is no skill.
      const isFolder = yield* fs.stat(folder).pipe(
        Effect.map(({ type }) => type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
      if (isFolder && (yield* exists(path.join(folder, "SKILL.md")))) {
        found.push(yield* one(folder));
      }
    }
    if (found.length === 0) {
      return yield* new SkillError({ path: at, reason: "not_found" });
    }
    skills.push(...found);
  }
  return skills;
});

/** What the instructions say of the skills: one line each, with the absolute path of its folder. */
export const listing = (skills: ReadonlyArray<Skill>): string =>
  [
    "Skills: each folder below has a SKILL.md on how to do one kind of work. When a skill's description fits what you are doing, read its SKILL.md, and the files it points to, with your file tools.",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`),
  ].join("\n");
