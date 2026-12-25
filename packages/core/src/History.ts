// A turn's input as text, rendered at the edge, where it becomes what a harness is sent; and a
// thread's title from it. What a session is told of the thread's past is `Handoff.ts`.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";

const TITLE_CHARS = 80;

/** A title from a thread's first message: its first line, cut short. */
export const titleOf = (message: string): string => {
  const line =
    message
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? "";
  return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1)}…`;
};

/** The commits of a child's worktree its parent is told by name: the last ones. */
const TOLD_COMMITS = 20;

/** Where a child left its work, as a line of its outcome: none for one with no worktree. */
const worktreeOf = ({ worktree }: Events.ChildOutcome): string => {
  if (worktree === undefined) {
    return "";
  }
  const { branch, commits, uncommitted } = worktree;
  const told = commits
    .slice(-TOLD_COMMITS)
    .map(({ sha, subject }) => `${sha.slice(0, 12)} ${subject}`);
  const more = commits.length - told.length;
  return [
    `\n  Its worktree: ${branch === undefined ? "detached" : `branch ${branch}`}`,
    commits.length === 0
      ? "no commits"
      : `commits ${more === 0 ? "" : `(${more} earlier, then) `}${told.join("; ")}`,
    ...(uncommitted ? ["with changes it did not commit"] : []),
  ].join(", ");
};

/** What a run came to, as a line for the thread that is told of it. */
export const outcomeLine = (child: Events.ChildOutcome): string => {
  const said =
    child.output !== undefined
      ? `: ${JSON.stringify(child.output)}`
      : child.text !== undefined && child.text !== ""
        ? `: ${child.text}`
        : "";
  const error = child.error === undefined ? "" : ` (${String(child.error)})`;
  const name = child.title === undefined ? (child.preset ?? child.job) : `"${child.title}"`;
  return `- ${name === undefined ? "" : `${name}, `}thread ${child.thread} (run ${child.run}) ${child.state}${error}${said}${worktreeOf(child)}`;
};

const decodeQuestions = Schema.decodeUnknownOption(Harness.QuestionRequest);

/** What a child asks, as lines for the thread that may answer it. */
const questionLines = ({ request, run, thread, asked }: Events.ChildQuestion): string => {
  const questions = Option.match(decodeQuestions(asked), {
    onNone: () => [],
    onSome: (known) => known.questions,
  }).map(({ id, prompt, options = [], multiSelect, allowFreeText }) => {
    const offered = options.map((option) => `${option.id} (${option.label})`).join(", ");
    const how = [
      ...(offered === "" ? [] : [`${multiSelect === true ? "any of" : "one of"}: ${offered}`]),
      ...(offered !== "" && allowFreeText === true ? ["or your own words"] : []),
    ].join(", ");
    return `  ${id}: ${prompt}${how === "" ? "" : ` [${how}]`}`;
  });
  return [`- request ${request} of thread ${thread} (run ${run})`, ...questions].join("\n");
};

/** A turn's input as text: its message, and its attachments as lines when `listAttachments`. */
export const textOf = (input: Events.TurnInput, listAttachments = true): string => {
  switch (input.kind) {
    case "message":
    case "steer": {
      const attached = input.attachments ?? [];
      return attached.length === 0 || !listAttachments
        ? input.text
        : `${input.text}\n\n${Harness.attachmentLines(attached)}`;
    }
    case "schedule":
    case "system":
      return input.text;
    default: {
      const { asking = [], running, settled, wait } = input;
      return [
        ...(settled.length === 0
          ? []
          : [
              wait === "notify"
                ? "What you started has ended:"
                : "What you waited for that has ended:",
              ...settled.map(outcomeLine),
            ]),
        ...(asking.length === 0
          ? []
          : [
              "What you started asks, and waits for the answer (pending_request, with `request` and `answers`):",
              ...asking.map(questionLines),
            ]),
        ...(settled.length === 0 && asking.length === 0 ? ["Nothing has ended yet."] : []),
        ...(running.length === 0 ? [] : [`Still running: ${running.join(", ")}`]),
      ].join("\n");
    }
  }
};

/**
 * A steer as the turn is told it: one an agent sent says so, since a message that comes in while
 * an agent works is otherwise read as its user's.
 */
export const steerTextOf = (
  { input, by }: { readonly input: Events.TurnInput; readonly by?: Events.Actor | undefined },
  listAttachments = true,
): string => {
  const text = textOf(input, listAttachments);
  return by?.kind === "agent"
    ? `[The agent ${by.label ?? by.id} sent this message while you work, not the user.]\n\n${text}`
    : text;
};

/** A turn's attachments, for a session that takes them. */
export const attachmentsOf = (input: Events.TurnInput): ReadonlyArray<Harness.Attachment> =>
  input.kind === "message" || input.kind === "steer" ? (input.attachments ?? []) : [];
