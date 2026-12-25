// Which errors are one issue: those of one service and one type, whose messages say the same once
// what differs each time is out of them (numbers, ids, paths, quoted text), and that come from the
// same place in the caller's own code.
import { createHash } from "node:crypto";

import { ERROR } from "./Records.ts";
import type { ErrorSeen, LogRecord, SpanRecord } from "./Records.ts";
import type { Attributes } from "./Schemas.ts";

/** The most of an error's message, and of its stack, an issue keeps, in characters. */
const MAX_MESSAGE = 2000;
const MAX_STACK = 16_000;
/** How much of a message, and how many frames, tell one issue from another. */
const MAX_COMPARED = 300;
const FRAMES = 2;
const MAX_LINE = 500;

/** What differs each time an error is made, and what stands for it. The order matters. */
const VARIABLE: ReadonlyArray<readonly [RegExp, string]> = [
  [/"(?:[^"\\\n]|\\.)*"|`[^`\n]*`|(?<![\p{L}\d])'(?:[^'\\\n]|\\.)*'/gu, "<text>"],
  [/\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>)]+/gi, "<url>"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>"],
  [/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi, "<id>"],
  // Nest's ids, and others with a prefix.
  [/\b[a-z]{2,10}_(?=[\w-]*[\dA-Z])[\w-]{10,}/g, "<id>"],
  [
    /(?:\b[A-Za-z]:)?(?:\\[\w.@+ -]+){2,}|(?:~|\.{1,2}|\b[\w.@+-]+)?(?:\/[\w.@+-]+){2,}\/?/g,
    "<path>",
  ],
  [/\b(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{8,}\b/gi, "<id>"],
  [/0x[\da-f]+/gi, "<n>"],
  [/\d+(?:[.,:]\d+)*/g, "<n>"],
  [/\s+/g, " "],
];

export const normalize = (message: string): string => {
  let same = message.slice(0, MAX_MESSAGE);
  for (const [pattern, name] of VARIABLE) {
    same = same.replaceAll(pattern, name);
  }
  return same.trim().slice(0, MAX_COMPARED);
};

interface Frame {
  readonly where: string;
  readonly file: string;
}

/** The files of others: packages, and the runtime's own. */
const NOT_OURS =
  /(?:^|[/\\])(?:node_modules|site-packages|dist-packages|\.pnpm)[/\\]|^node:|^internal[/\\]|^bun:|^<|^native$|lib[/\\]python\d/;

/** The frames of a stack, the innermost first: V8's, Python's, or JVM's lines. */
const framesOf = (stack: string): ReadonlyArray<Frame> => {
  const frames: Array<Frame> = [];
  let python = false;
  for (const whole of stack.slice(0, MAX_STACK).split("\n")) {
    const line = whole.slice(0, MAX_LINE);
    const py = /^\s*File "([^"]+)", line \d+(?:, in (.+))?/.exec(line);
    if (py !== null) {
      python = true;
      frames.push({ file: py[1] ?? "", where: py[2] ?? "" });
      continue;
    }
    const v8 =
      /^\s*at (?:(.+?) \()?((?:file:\/\/|node:|[A-Za-z]:\\|\/|\.|[\w@-]).*?)(?::\d+){1,2}\)?$/.exec(
        line,
      );
    if (v8 !== null) {
      frames.push({ file: (v8[2] ?? "").replace(/^file:\/\//, ""), where: v8[1] ?? "" });
      continue;
    }
    const jvm = /^\s*at ([\w$.]+)\(([\w$]+\.\w+)(?::\d+)?\)$/.exec(line);
    if (jvm !== null) {
      frames.push({ file: jvm[2] ?? "", where: jvm[1] ?? "" });
    }
  }
  // Python tells the innermost last.
  return python ? frames.toReversed() : frames;
};

/** The end of a path: what comes before it differs from machine to machine. */
const shortPath = (file: string): string => file.split(/[/\\]/).slice(-3).join("/");

const nameOf = ({ where, file }: Frame): string =>
  where === "" ? shortPath(file) : `${where} (${shortPath(file)})`;

/** An error, as an attribute set of `exception.*` has it, as an issue. */
const seen = (
  service: string,
  error: { readonly type: string; readonly message: string; readonly stack: string | undefined },
): ErrorSeen => {
  const own = framesOf(error.stack ?? "").filter(({ file }) => !NOT_OURS.test(file));
  const names = own.slice(0, FRAMES).map(nameOf);
  const [culprit] = names;
  const parts = [service, error.type, normalize(error.message), ...names.map(normalizeFrame)];
  return {
    // The parts are apart by what none of them has.
    issue: createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16),
    type: error.type,
    message: error.message.slice(0, MAX_MESSAGE),
    ...(culprit === undefined ? {} : { culprit }),
    ...(error.stack === undefined ? {} : { stack: error.stack.slice(0, MAX_STACK) }),
  };
};

/** A frame without what a build puts in a file's name. */
const normalizeFrame = (frame: string): string =>
  frame.replaceAll(/[-.](?=[\w-]*\d)[\w-]{6,}(?=\.\w+\)?$)/g, "").replaceAll(/\d+/g, "<n>");

const textOf = (attributes: Attributes, key: string): string | undefined => {
  const value = attributes[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

const exceptionOf = (attributes: Attributes) => ({
  type: textOf(attributes, "exception.type"),
  message: textOf(attributes, "exception.message"),
  stack: textOf(attributes, "exception.stacktrace"),
});

/** The error of a span that failed: the last exception it told of, or its status. */
export const ofSpan = (span: SpanRecord, service: string): ErrorSeen | undefined => {
  if (span.status !== "error") {
    return undefined;
  }
  const event = span.events.findLast(({ name }) => name === "exception");
  const told = exceptionOf(event?.attributes ?? span.attributes);
  return seen(service, {
    type: told.type ?? textOf(span.attributes, "error.type") ?? "Error",
    message: told.message ?? span.statusMessage ?? span.name,
    stack: told.stack,
  });
};

/** The error of a log that is one, by its severity. */
export const ofLog = (log: LogRecord, service: string): ErrorSeen | undefined => {
  if (log.severity < ERROR) {
    return undefined;
  }
  const told = exceptionOf(log.attributes);
  const [line = ""] = log.body.split("\n");
  return seen(service, {
    type: told.type ?? textOf(log.attributes, "error.type") ?? "Error",
    message: told.message ?? line,
    stack: told.stack,
  });
};
