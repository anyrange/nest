// A turn's input as text, rendered at the edge, where it becomes what a harness is sent; and a
// thread's title from it. What a session is told of the thread's past is `Handoff.ts`.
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
      const settled = input.settled.map((child) => {
        const said =
          child.output !== undefined
            ? `: ${JSON.stringify(child.output)}`
            : child.text !== undefined && child.text !== ""
              ? `: ${child.text}`
              : "";
        const error = child.error === undefined ? "" : ` (${String(child.error)})`;
        return `- ${child.agent} (run ${child.run}, thread ${child.thread}) ${child.state}${error}${said}`;
      });
      return [
        input.wait === "notify"
          ? "Runs you started with notify have ended:"
          : "The runs you waited for that have ended:",
        ...(settled.length === 0 ? ["(none)"] : settled),
        ...(input.running.length === 0 ? [] : [`Still running: ${input.running.join(", ")}`]),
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
