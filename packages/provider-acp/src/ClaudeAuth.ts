// Signing Claude Code in and out with its own `claude auth login`, `status` and `logout`, as
// t3code does (`ClaudeAuth.ts`). Claude Code makes the sign-in page's address, takes the code or
// the browser's answer and keeps the account; Nest hands it the pasted code on stdin, and never
// reads a credential. What it prints is read for that address alone.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { failed, notInstalled } from "@nest/core/Auth";
import type { Capability, Method } from "@nest/core/Auth";
import { childEnv } from "@nest/core/childEnv";

import { signedIn } from "./Claude.ts";
import type { Program } from "./Claude.ts";

/** The ways `claude auth login` signs in, each by its flag. */
const METHODS = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "A Claude Pro, Max, Team or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "API usage billed to an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Your organization's SSO.",
    type: "agent",
  },
] as const satisfies ReadonlyArray<Method>;

const SIGN_IN_HOST = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;

/** The sign-in page's address, when that is what `text` is. */
export const signInUrl = (text: string): string | undefined => {
  const given = text.trim();
  const url = /\s/.test(given) ? null : URL.parse(given);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    SIGN_IN_HOST.test(url.hostname)
    ? given
    : undefined;
};

/** How long Claude Code has, once it complained of a code, to exit rather than take another. */
const RETRY_AFTER = Duration.seconds(1);

const quoted = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

/**
 * A program to give Claude Code as its browser: it writes the address it is to open to a file,
 * so that the person's own client opens it, with the answer on a port of this machine. `opened`
 * is that address, once there is one.
 */
const recorder = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "nest-claude-login-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const program = join(directory, "browser");
  const file = join(directory, "url");
  yield* Effect.sync(() =>
    writeFileSync(
      program,
      `#!/bin/sh\nprintf '%s' "$1" > ${quoted(`${file}.part`)} && mv ${quoted(`${file}.part`)} ${quoted(file)}\n`,
      { mode: 0o700 },
    ),
  );
  const opened = Effect.gen(function* () {
    while (true) {
      const url = yield* Effect.sync(() => {
        try {
          return signInUrl(readFileSync(file, "utf8"));
        } catch {
          // Not written yet.
          return undefined;
        }
      });
      if (url !== undefined) {
        return url;
      }
      yield* Effect.sleep("100 millis");
    }
  });
  return { program, opened };
});

/** How the machine's `claude` is signed in and out; without one, why it cannot be. */
export const make = (
  program: Program | undefined,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Capability => {
  if (program === undefined) {
    return notInstalled("Claude Code");
  }

  const spawn = (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>> = {},
    stdin?: Stream.Stream<string>,
  ) =>
    spawner.spawn(
      ChildProcess.make(program.command, [...(program.args ?? []), ...args], {
        env: childEnv({ ...program.env, ...env }),
        extendEnv: true,
        cwd: tmpdir(),
        ...(stdin === undefined
          ? {}
          : { stdin: { stream: Stream.encodeText(stdin), endOnDone: true } }),
        forceKillAfter: Duration.seconds(3),
      }),
    );

  const status = signedIn(program).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const signIn: Capability["signIn"] = Effect.fnUntraced(function* (method, flow) {
    if (!METHODS.some((each) => each.id === method)) {
      return yield* failed("Claude Code has no such sign-in method.");
    }
    // Windows has no one program to stand in for a browser: the code is pasted there too.
    const local = flow.browser === "local" && process.platform !== "win32";
    const browser = local ? yield* recorder : undefined;
    const codes = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(codes));
    yield* flow.changing;
    const handle = yield* spawn(
      ["auth", "login", `--${method}`],
      // `true` opens nothing: the address is only printed, and it opens no browser here.
      { BROWSER: browser?.program ?? "true" },
      Stream.fromQueue(codes),
    ).pipe(Effect.mapError(() => failed("Claude Code could not start to sign in.")));

    const exited = yield* handle.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError(() => failed("Claude Code stopped before the sign-in was done.")),
      Effect.forkScoped,
    );
    const printed = yield* Deferred.make<string>();
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = signInUrl(line);
        return url === undefined ? Effect.void : Deferred.succeed(printed, url);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    // Claude Code says on stderr what was wrong with a code, and waits for another one.
    const complaints = yield* Queue.sliding<void>(1);
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        text.trim() === "" ? Effect.void : Queue.offer(complaints, undefined),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    const url = yield* Effect.raceFirst(
      browser?.opened ?? Deferred.await(printed),
      Effect.andThen(
        Fiber.join(exited),
        Effect.fail(failed("Claude Code stopped before it showed a sign-in page.")),
      ),
    );
    const ask = { type: "browser", url, requiresConsent: false, acceptsCode: !local } as const;
    /** Codes, until Claude Code has one it goes on with, and exits. */
    const paste = Effect.gen(function* () {
      let message: string | undefined;
      while (true) {
        const response = yield* flow.ask(ask, message);
        if (response.type !== "code") {
          continue;
        }
        yield* Queue.clear(complaints);
        yield* Queue.offer(codes, `${response.code}\n`);
        yield* Queue.take(complaints);
        yield* Effect.sleep(RETRY_AFTER);
        message = "Claude Code did not take that code. Copy all of it, and paste it again.";
      }
    });
    if (local) {
      yield* flow.show(ask);
    }
    const code = yield* local ? Fiber.join(exited) : Effect.raceFirst(Fiber.join(exited), paste);
    yield* flow.verifying;
    if (code !== 0) {
      return yield* failed("Claude Code could not finish the sign-in. Start again.");
    }
    if ((yield* status) !== true) {
      return yield* failed("Claude Code does not say that it is signed in. Start again.");
    }
  });

  return {
    describe: Effect.succeed({ methods: METHODS, canSignOut: true }),
    signIn,
    signOut: Effect.gen(function* () {
      const handle = yield* spawn(["auth", "logout"]);
      const [code] = yield* Effect.all(
        [handle.exitCode, Stream.runDrain(handle.stdout), Stream.runDrain(handle.stderr)],
        { concurrency: "unbounded" },
      );
      return Number(code);
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((code) =>
        code === 0 ? Effect.void : Effect.fail(failed("Claude Code could not sign out.")),
      ),
    ),
  };
};
