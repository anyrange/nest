// A thread mentioned in another: its transcript, as a Markdown file that goes with the message.
// Perch's agent reads the threads of its own project, and a read-only run none: the transcript is
// for those, and for the threads of other projects.
import { api } from "./api.ts";

const MAX_RUNS = 30;

/** What a thread row carries when it is dragged: its id, for a composer to attach it. */
export const THREAD_DRAG = "application/x-perch-thread";
const MAX_CHARS = 60_000;

/** The thread's transcript so far: each message and the answer to it, newest last. */
export const threadFile = async (thread: string, title: string): Promise<File> => {
  const timeline = await api.timeline(thread, { limit: MAX_RUNS });
  const turns = timeline.runs.map((run) => {
    const said = run.items.flatMap((item) =>
      item.kind === "message" && item.message.text.trim() !== "" ? [item.message.text.trim()] : [],
    );
    const answer = said.length > 0 ? said.join("\n\n") : (run.text ?? `(${run.state})`);
    return `### Asked\n\n${run.prompt}\n\n### Answered\n\n${answer}`;
  });
  let body = turns.join("\n\n---\n\n");
  if (body.length > MAX_CHARS) {
    body = `(Earlier turns left out.)\n\n${body.slice(body.length - MAX_CHARS)}`;
  }
  const header = [
    `# Thread: ${title}`,
    "",
    `The person mentioned this other thread of theirs (id ${thread}) for context.`,
    timeline.hasMore
      ? `Its last ${timeline.runs.length} runs, of ${timeline.totalRuns}:`
      : "Its runs:",
    "",
  ].join("\n");
  const name = `Thread · ${title.replaceAll(/[/\\:]/g, " ").slice(0, 60)}.md`;
  return new File([`${header}\n${body}\n`], name, { type: "text/markdown" });
};
