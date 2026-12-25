// An error's message with the chain of its causes, for the operator's own eyes: the CLI's output,
// the server's logs, and a tool's answer to the agent that called it. Never for an HTTP body,
// where the message alone goes: a cause may hold an agent's stderr, a path or a command's output.

const messageOf = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null && "message" in value) {
    return String(value.message);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/**
 * `message`, then each `cause` on a line of its own, at most `depth` deep; for an error with
 * `attempts` (`ModelsExhausted`), each attempt's causes too.
 */
export const withCauses = (error: unknown, depth = 4): string => {
  const lines = [messageOf(error)];
  const said = new Set(lines);
  if (typeof error === "object" && error !== null && "attempts" in error) {
    const attempts = Array.isArray(error.attempts) ? (error.attempts as Array<unknown>) : [];
    for (const attempt of attempts) {
      if (typeof attempt !== "object" || attempt === null || !("cause" in attempt)) {
        continue;
      }
      const text = withCauses(attempt.cause, depth - 1);
      lines.push(...text.split("\n").map((line) => `  ${line}`));
    }
  }
  let current: unknown = error;
  for (let level = 0; level < depth; level++) {
    if (typeof current !== "object" || current === null || !("cause" in current)) {
      break;
    }
    current = current.cause;
    if (current === undefined || current === null) {
      break;
    }
    const text = messageOf(current);
    if (text !== "" && !said.has(text)) {
      said.add(text);
      lines.push(`  caused by: ${text}`);
    }
  }
  return lines.join("\n");
};
