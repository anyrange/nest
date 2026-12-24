// Signing Antigravity in with its own `agy acp --login`, as t3code does (`AntigravityAuth.ts`): it
// prints Google's page, and takes the code that page ends with on stdin. The code goes to `agy` and
// nowhere else. Signing out removes the profile's own sign-in and leaves the machine's: `agy`'s own
// `logout` would take that away with it (see `Antigravity.ts`).
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";

import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { failed } from "@nest/core/Auth";
import type { Capability, Method } from "@nest/core/Auth";
import { childEnv } from "@nest/core/childEnv";

import * as Antigravity from "./Antigravity.ts";

const GOOGLE = {
  id: "google",
  name: "Google account",
  description: "Your Antigravity plan, by Google's own page.",
  type: "agent",
} as const satisfies Method;

/** The page Google sends the person to at the end, which shows the code. */
const REDIRECT = "https://antigravity.google/oauth-callback";
const LONGEST = 16_384;

export interface SignInPage {
  readonly url: string;
  readonly state: string;
}

/** Google's sign-in page for `agy`, when that is what a line is. */
export const signInPage = (line: string): SignInPage | undefined => {
  const given = line.trim();
  const url = given.length > LONGEST || /\s/.test(given) ? null : URL.parse(given);
  const [state, ...others] = url?.searchParams.getAll("state") ?? [];
  return url?.origin === "https://accounts.google.com" &&
    url.pathname === "/o/oauth2/auth" &&
    url.username === "" &&
    url.password === "" &&
    url.searchParams.get("response_type") === "code" &&
    url.searchParams.get("redirect_uri") === REDIRECT &&
    state !== undefined &&
    state !== "" &&
    others.length === 0
    ? { url: given, state }
    : undefined;
};

/** What a person pasted, as `agy` takes it: the code, or the address of this sign-in's last page. */
export const pastedCode = (page: SignInPage, pasted: string): string | undefined => {
  const given = pasted.trim();
  if (/^[\w./~-]{1,2048}$/.test(given)) {
    return given;
  }
  const url = given.length > LONGEST || /\s/.test(given) ? null : URL.parse(given);
  return url !== null &&
    `${url.origin}${url.pathname}` === REDIRECT &&
    url.searchParams.get("state") === page.state &&
    (url.searchParams.get("code") ?? "") !== ""
    ? given
    : undefined;
};

/** How the profile is signed in and out. One that runs on a key has no sign-in. */
export const make = (
  profile: Antigravity.Profile,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Capability => {
  const { label } = profile;
  const usesGoogle = profile.method === "oauth-personal";

  const signIn: Capability["signIn"] = Effect.fnUntraced(function* (method, flow) {
    if (!usesGoogle || method !== GOOGLE.id) {
      return yield* failed(`${label} has no such sign-in method.`);
    }
    yield* Effect.try({
      try: () => Antigravity.prepare(profile),
      catch: () => failed(`${label}'s folder could not be made.`),
    });
    const codes = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(codes));
    yield* flow.changing;
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(profile.command, [...Antigravity.argsOf(profile), "--login"], {
          // With no display it prints the address, and opens nothing on this machine.
          env: childEnv({ ...profile.env, DISPLAY: undefined, WAYLAND_DISPLAY: undefined }),
          extendEnv: true,
          cwd: tmpdir(),
          stdin: { stream: Stream.encodeText(Stream.fromQueue(codes)), endOnDone: true },
          forceKillAfter: Duration.seconds(3),
        }),
      )
      .pipe(Effect.mapError(() => failed(`${label} could not start to sign in.`)));
    const exited = yield* handle.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError(() => failed(`${label} stopped before the sign-in was done.`)),
      Effect.forkScoped,
    );
    const printed = yield* Deferred.make<SignInPage>();
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const page = signInPage(line);
        return page === undefined ? Effect.void : Deferred.succeed(printed, page);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(handle.stderr).pipe(Effect.ignore, Effect.forkScoped);

    const page = yield* Effect.raceFirst(
      Deferred.await(printed),
      Effect.andThen(
        Fiber.join(exited),
        Effect.fail(failed(`${label} stopped before it showed a sign-in page.`)),
      ),
    );
    /** The code, until it reads as one: `agy` takes a single one, right or wrong. */
    const paste = Effect.gen(function* () {
      let message: string | undefined;
      while (true) {
        const response = yield* flow.ask(
          { type: "browser", url: page.url, requiresConsent: false, acceptsCode: true },
          message,
        );
        const code = response.type === "code" ? pastedCode(page, response.code) : undefined;
        if (code !== undefined) {
          yield* Queue.offer(codes, `${code}\n`);
          return yield* Effect.never;
        }
        message = "That is not the code. Copy all of it from the page, or the page's address.";
      }
    });
    const code = yield* Effect.raceFirst(Fiber.join(exited), paste);
    yield* flow.verifying;
    if (code !== 0 || !Antigravity.isSignedIn(profile)) {
      return yield* failed(`${label} could not finish the sign-in. Start again.`);
    }
  });

  return {
    describe: Effect.succeed({ methods: usesGoogle ? [GOOGLE] : [], canSignOut: usesGoogle }),
    signIn,
    signOut: usesGoogle
      ? Effect.try({
          try: () => rmSync(Antigravity.signInFile(profile), { force: true }),
          catch: () => failed(`${label} could not sign out.`),
        })
      : Effect.fail(failed(`${label} runs on the key it was given: take that away.`)),
  };
};
