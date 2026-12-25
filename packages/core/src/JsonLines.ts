// A child process that speaks one JSON value per line on stdin and stdout: ACP agents and Pi in
// RPC mode both do. Records are split on LF only, with a trailing CR dropped: Node's readline
// also splits on U+2028 and U+2029, which are valid inside JSON strings (Pi's RPC docs, and
// t3code's provider-pi `rpc.ts`, make the same point).
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { childEnv } from "./childEnv.ts";
import { HarnessError } from "./Harness.ts";

/** A running process and its two pipes. */
export interface JsonLines {
  /** Writes one record. Fails once the process is gone. */
  readonly send: (record: unknown) => Effect.Effect<void, HarnessError>;
  /** Fails, with why, once the process has ended or its output has closed. */
  readonly closed: Effect.Effect<never, HarnessError>;
  readonly isClosed: Effect.Effect<boolean>;
  /** The last lines the process wrote to stderr. */
  readonly stderr: Effect.Effect<string>;
}

export interface Options {
  /** For messages. */
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Added to Nest's own environment; `undefined` removes a variable. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string | undefined;
  /** Gets each record, in order. A record that is not JSON is dropped. */
  readonly onRecord: (record: unknown) => Effect.Effect<void>;
  /** Writes the process's stderr through to Nest's. */
  readonly debug?: boolean | undefined;
  /**
   * Whether stopping the process ends its stdin before signalling it. Default true. Pi quits on
   * end of input without running its SIGTERM handler, so the signal that follows can cut its
   * cleanup short; t3code's provider-pi (`rpc.ts`) keeps stdin open for it, and so does Nest.
   */
  readonly endStdinOnStop?: boolean | undefined;
}

/** `NEST_DEBUG`, read as config: the protocols whose traffic to write to stderr (`acp`, `pi`). */
export const debugTopics = Config.String("NEST_DEBUG").pipe(
  Config.withDefault(""),
  Effect.orElseSucceed(() => ""),
);

const MAX_RECORD = 64 * 1024 * 1024;
const STDERR_LINES = 20;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Splits text into LF-terminated records, keeping what is left for the next chunk. */
const framer = () => {
  let buffer = "";
  return (chunk: string): ReadonlyArray<string> => {
    buffer += chunk;
    const lines: Array<string> = [];
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
      newline = buffer.indexOf("\n");
    }
    // A record this large is a broken peer; drop it rather than hold it.
    if (buffer.length > MAX_RECORD) {
      buffer = "";
    }
    return lines;
  };
};

/**
 * Starts the process in the caller's scope, which stops it when it closes: stdin is ended
 * first, then the process group is sent SIGTERM, and SIGKILL three seconds later.
 */
export const spawn = Effect.fnUntraced(function* (
  options: Options,
): Effect.fn.Return<
  JsonLines,
  HarnessError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();
  const down = yield* Deferred.make<never, HarnessError>();
  const stderr = yield* Ref.make<ReadonlyArray<string>>([]);
  const endStdin = options.endStdinOnStop ?? true;

  const handle = yield* spawner
    .spawn(
      ChildProcess.make(options.command, [...options.args], {
        env: childEnv(options.env),
        extendEnv: true,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stdin: {
          stream: Stream.encodeText(Stream.fromQueue(outgoing)),
          endOnDone: endStdin,
        },
        forceKillAfter: Duration.seconds(3),
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new HarnessError({
            kind: "provider",
            harness: options.label,
            reason: "start_failed",
            cause,
          }),
      ),
    );

  // Ending stdin first lets an agent shut down in order before the spawner signals it.
  if (endStdin) {
    yield* Effect.addFinalizer(() => Queue.end(outgoing));
  }

  const tail = Ref.get(stderr).pipe(Effect.map((lines) => lines.slice(-5).join("\n")));

  yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach(
      Effect.fnUntraced(function* (chunk) {
        if (options.debug === true) {
          process.stderr.write(chunk);
        }
        const lines = chunk.split("\n").filter((line) => line.trim() !== "");
        yield* Ref.update(stderr, (kept) => [...kept, ...lines].slice(-STDERR_LINES));
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const frame = framer();
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.forEach(
        frame(chunk),
        (line) => {
          if (line.trim() === "") {
            return Effect.void;
          }
          const record = decodeJson(line);
          return record._tag === "Some" ? options.onRecord(record.value) : Effect.void;
        },
        { discard: true },
      ),
    ),
    Effect.ignore,
    // The output closed: say how the process ended, when it says so in time.
    Effect.andThen(
      Effect.gen(function* () {
        const status = yield* handle.exitCode.pipe(
          Effect.map(Number),
          Effect.orElseSucceed(() => "a signal"),
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.succeed("its output closed"),
          }),
        );
        const exitCode = typeof status === "number" ? status : undefined;
        const how = exitCode === undefined ? status : `code ${exitCode}`;
        const lines = yield* tail;
        // What it wrote to stderr says why; it stays in the cause, out of the message.
        yield* Deferred.fail(
          down,
          new HarnessError({
            kind: "provider",
            harness: options.label,
            reason: "exited",
            ...(exitCode === undefined ? {} : { exitCode }),
            cause: new Error(
              `${options.command} exited (${how})${lines === "" ? "" : `:\n${lines}`}`,
            ),
          }),
        );
        yield* Queue.end(outgoing);
      }),
    ),
    Effect.forkScoped,
  );

  // Closing the scope ends the process: from then on it counts as gone.
  yield* Effect.addFinalizer(() =>
    Deferred.fail(
      down,
      new HarnessError({ kind: "provider", harness: options.label, reason: "stopped" }),
    ),
  );

  return {
    send: Effect.fnUntraced(function* (record) {
      if (yield* Deferred.isDone(down)) {
        return yield* Deferred.await(down);
      }
      yield* Queue.offer(outgoing, `${JSON.stringify(record)}\n`);
      return undefined;
    }),
    closed: Deferred.await(down),
    isClosed: Deferred.isDone(down),
    stderr: tail,
  };
});

/**
 * Runs a command to its end, as for its `--version`: its stdout, trimmed, or `undefined` when it
 * cannot start, exits with another code than 0, or takes longer than `timeout` (5 seconds by
 * default). With `anyExit`, its stdout whatever code it exits with: `claude auth status` says
 * "signed out" with a 1. Never fails.
 */
export const output = (options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly anyExit?: boolean | undefined;
}): Effect.Effect<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(options.command, [...options.args], {
        env: childEnv(options.env ?? {}),
        extendEnv: true,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        forceKillAfter: Duration.seconds(1),
      }),
    );
    const [text, code] = yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.runDrain),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([stdout, , exit]) => [stdout, exit] as const));
    return Number(code) === 0 || options.anyExit === true ? text.trim() : undefined;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout ?? Duration.seconds(5),
      orElse: () => Effect.succeed(undefined),
    }),
    Effect.orElseSucceed(() => undefined),
  );

/** The first version number in a program's `--version` output: `1.8.0` of `codex-cli 1.8.0`. */
export const versionOf = (text: string | undefined): string | undefined =>
  text?.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/)?.[0];
