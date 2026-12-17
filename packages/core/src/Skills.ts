// Skills: folders with a `SKILL.md` whose front matter names the skill and says when to use it.
// Nest copies nothing into the workspace, which is somebody's repository: it tells the agent
// where each skill is, and the agent reads it with its own file tools when it needs it. A
// harness that takes skill folders itself (Pi's `--skill`) gets them instead of the listing.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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

/** The `key: value` fields of a `SKILL.md`'s front matter; a `>` or `|` value folds its lines. */
export const frontMatter = (text: string): Record<string, string> => {
  const block = FRONT_MATTER.exec(text)?.[1];
  if (block === undefined) {
    return {};
  }
  const fields: Record<string, string> = {};
  const lines = block.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[index] ?? "");
    if (match === null) {
      continue;
    }
    const [, key = "", raw = ""] = match;
    let value = raw.trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const folded: Array<string> = [];
      while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1] ?? "")) {
        folded.push((lines[++index] ?? "").trim());
      }
      value = folded.join(" ");
    }
    fields[key] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return fields;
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
    const fields = frontMatter(text);
    const description = fields["description"];
    if (description === undefined || description === "") {
      return yield* new SkillError({ path: folder, reason: "no_description" });
    }
    return { name: fields["name"] || path.basename(folder), description, path: folder };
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
      if (yield* exists(path.join(folder, "SKILL.md"))) {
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
