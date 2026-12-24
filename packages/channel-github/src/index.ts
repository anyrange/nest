// Adapted from Flue's @flue/github (packages/github/src/{index,webhook,errors}.ts,
// https://github.com/withastro/flue), Copyright Flue contributors, licensed under the Apache
// License 2.0. Changed for Nest: the route is an `effect/http` route (`webhook`) or a Web handler
// (`handler`), both on one verification, the handler gets the event, payload and delivery ID
// flat, and thread keys replace Flue's agent instance IDs. See NOTICE.
import type { EventPayloadMap, WebhookEventName } from "@octokit/webhooks-types";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { respond } from "@nest/core/Http";

export type { EventPayloadMap, WebhookEventName } from "@octokit/webhooks-types";

/** One verified delivery, with `payload` typed by `event`. */
export type Delivery = {
  [Event in WebhookEventName]: {
    /** The `X-GitHub-Event` header. Narrows `payload`. */
    readonly event: Event;
    readonly payload: EventPayloadMap[Event];
    /**
     * The `X-GitHub-Delivery` header. A redelivery keeps it, so it is the `idempotencyKey` to
     * dispatch with.
     */
    readonly delivery: string;
  };
}[WebhookEventName];

export interface WebhookOptions<E, R> {
  /** The secret set on the GitHub webhook, or the config that holds it. */
  readonly secret: Redacted.Redacted | Config.Config<Redacted.Redacted>;
  /** The largest body accepted, in bytes. Default 25 MiB, GitHub's own limit. */
  readonly bodyLimit?: number;
  /**
   * Gets every verified delivery but `ping`, which the route answers. What it succeeds with is
   * the answer: nothing is an empty 200, a response passes through, anything else is JSON.
   */
  readonly handle: (delivery: Delivery) => Effect.Effect<unknown, E, R>;
}

/** An issue or pull request; a pull request is named by its issue number. */
export const IssueRef = Schema.Struct({
  owner: Schema.String.check(Schema.isMinLength(1)),
  repo: Schema.String.check(Schema.isMinLength(1)),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type IssueRef = typeof IssueRef.Type;

const isIssueRef = Schema.is(IssueRef);

const DEFAULT_BODY_LIMIT = 25 * 1024 * 1024;
const encoder = new TextEncoder();

/**
 * The thread key of an issue or pull request, `github:owner/repo#12`: dispatch with it as `key`,
 * and each issue's messages go to the agent's one thread of it.
 */
export const key = (ref: IssueRef): string =>
  `github:${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}#${ref.number}`;

/** The issue or pull request of a thread key made by `key`, or `undefined`. */
export const parseKey = (value: string): IssueRef | undefined => {
  const match = /^github:([^/#]+)\/([^/#]+)#([1-9]\d*)$/.exec(value);
  if (match === null) {
    return undefined;
  }
  const ref = {
    owner: decodeURIComponent(match[1] ?? ""),
    repo: decodeURIComponent(match[2] ?? ""),
    number: Number(match[3]),
  };
  return isIssueRef(ref) ? ref : undefined;
};

/** What `issueOf` reads of a delivery's payload. */
const IssuePayload = Schema.Struct({
  repository: Schema.optional(
    Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) }),
  ),
  issue: Schema.optional(Schema.Struct({ number: Schema.Number })),
  pull_request: Schema.optional(Schema.Struct({ number: Schema.Number })),
});
const decodeIssuePayload = Schema.decodeUnknownOption(IssuePayload);

/** The issue or pull request a delivery is about, for the events that have one; else `undefined`. */
export const issueOf = (delivery: Delivery): IssueRef | undefined => {
  const payload = decodeIssuePayload(delivery.payload);
  if (Option.isNone(payload)) {
    return undefined;
  }
  const { repository, issue, pull_request } = payload.value;
  const number = issue?.number ?? pull_request?.number;
  if (repository === undefined || number === undefined) {
    return undefined;
  }
  return { owner: repository.owner.login, repo: repository.name, number };
};

/** A delivery as a signal: what `nest.signal(name, { id, payload })` takes. */
export interface DeliverySignal {
  readonly name: string;
  readonly id: string;
  readonly payload: unknown;
}

const Person = Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String })));

/** What `signalsOf` reads of a delivery's payload. */
const SignalPayload = Schema.Struct({
  action: Schema.optional(Schema.String),
  repository: Schema.optional(
    Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) }),
  ),
  sender: Person,
  pull_request: Schema.optional(
    Schema.Struct({
      merged: Schema.optional(Schema.NullOr(Schema.Boolean)),
      html_url: Schema.optional(Schema.String),
      head: Schema.optional(Schema.Struct({ sha: Schema.String })),
    }),
  ),
  issue: Schema.optional(Schema.Struct({ html_url: Schema.optional(Schema.String) })),
  comment: Schema.optional(
    Schema.Struct({ body: Schema.String, html_url: Schema.String, user: Person }),
  ),
  review: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      body: Schema.NullOr(Schema.String),
      html_url: Schema.String,
      user: Person,
    }),
  ),
  check_suite: Schema.optional(
    Schema.Struct({
      conclusion: Schema.NullOr(Schema.String),
      head_sha: Schema.String,
      pull_requests: Schema.Array(Schema.Struct({ number: Schema.Number })),
      app: Schema.optional(Schema.Struct({ name: Schema.String })),
    }),
  ),
  deployment_status: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      environment: Schema.optional(Schema.String),
      target_url: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const decodeSignalPayload = Schema.decodeUnknownOption(SignalPayload);

/** How a deployment ended; its other states are on the way there. */
const DEPLOYED = new Set(["success", "failure", "error"]);

/**
 * What a delivery says happened, as signals to send (`nest.signal`), for a job that waits for one
 * (`job.wait`) or a thread that follows it. Each has the key of its issue or pull request (`key`)
 * and what happened to it:
 *
 * - `github:owner/repo#12:merged` and `:closed` (a merged pull request sends both), `:pushed` (new
 *   commits on a pull request), `:review`, `:comment`, and `:checks`, when an app's checks of a
 *   pull request ended (`conclusion`, `sha`, `app`).
 * - `github:owner/repo:deployed`, when a deployment ended (`state`, `environment`).
 *
 * None for any other delivery. What a comment or a review says is anyone's words.
 */
export const signalsOf = (delivery: Delivery): ReadonlyArray<DeliverySignal> => {
  const read = Option.getOrUndefined(decodeSignalPayload(delivery.payload));
  if (read?.repository === undefined) {
    return [];
  }
  const { action, repository, sender, check_suite: suite, deployment_status: deployed } = read;
  const owner = repository.owner.login;
  const repo = repository.name;
  const issue = issueOf(delivery);
  const made = (subject: string, what: string, payload: DeliverySignal["payload"]) => {
    const name = `${subject}:${what}`;
    return { name, id: `${delivery.delivery}:${name}`, payload };
  };
  const about = (what: string, payload: DeliverySignal["payload"]) =>
    issue === undefined ? [] : [made(key(issue), what, payload)];
  const by = sender?.login;
  const url = read.pull_request?.html_url ?? read.issue?.html_url;
  switch (delivery.event) {
    case "pull_request":
    case "issues": {
      const sha = read.pull_request?.head?.sha;
      if (action === "synchronize") {
        return about("pushed", { url, sha, by });
      }
      if (action !== "closed") {
        return [];
      }
      const merged = read.pull_request?.merged === true;
      return [
        ...(merged ? about("merged", { url, sha, by }) : []),
        ...about("closed", { url, by, merged }),
      ];
    }
    case "pull_request_review":
      return action === "submitted" && read.review !== undefined
        ? about("review", {
            state: read.review.state,
            body: read.review.body ?? "",
            url: read.review.html_url,
            by: read.review.user?.login,
          })
        : [];
    case "issue_comment":
    case "pull_request_review_comment":
      return action === "created" && read.comment !== undefined
        ? about("comment", {
            body: read.comment.body,
            url: read.comment.html_url,
            by: read.comment.user?.login,
          })
        : [];
    case "check_suite":
      return action === "completed" && suite !== undefined
        ? suite.pull_requests.map(({ number }) =>
            made(key({ owner, repo, number }), "checks", {
              conclusion: suite.conclusion,
              sha: suite.head_sha,
              app: suite.app?.name,
            }),
          )
        : [];
    case "deployment_status":
      return deployed !== undefined && DEPLOYED.has(deployed.state)
        ? [
            made(`github:${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, "deployed", {
              state: deployed.state,
              environment: deployed.environment,
              url: deployed.target_url ?? undefined,
            }),
          ]
        : [];
    default:
      return [];
  }
};

const parseSignature = (header: string | undefined): Uint8Array | undefined => {
  const hex = /^sha256=([0-9a-fA-F]{64})$/.exec(header ?? "")?.[1];
  if (hex === undefined) {
    return undefined;
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const importKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    toArrayBuffer(encoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

/** What a request's headers say before its body is read: a status to answer, or nothing. */
const checkHeaders = (
  header: (name: string) => string | undefined,
  limit: number,
): number | undefined => {
  const length = header("content-length");
  if (length !== undefined) {
    if (!/^\d+$/.test(length)) {
      return 400;
    }
    if (Number(length) > limit) {
      return 413;
    }
  }
  const mediaType = header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" ? undefined : 415;
};

/**
 * A delivery from its exact bytes, checked against `X-Hub-Signature-256` with Web Crypto (in
 * constant time) before anything parses it; or the status to answer with: 401 for a missing or
 * wrong signature, 400 for a body that is not a JSON object or headers that are missing, and 200
 * for `ping`, which the route answers itself.
 */
const deliveryOf = async (
  key: CryptoKey,
  header: (name: string) => string | undefined,
  body: Uint8Array,
): Promise<Delivery | number> => {
  const signature = parseSignature(header("x-hub-signature-256"));
  const verified =
    signature !== undefined &&
    (await crypto.subtle
      .verify("HMAC", key, toArrayBuffer(signature), toArrayBuffer(body))
      .catch(() => false));
  if (!verified) {
    return 401;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return 400;
  }
  const event = header("x-github-event");
  const delivery = header("x-github-delivery");
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    !event ||
    !delivery
  ) {
    return 400;
  }
  if (event === "ping") {
    return 200;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a delivery GitHub signed: its payload is what its event names, as @octokit/webhooks-types has it, which Nest does not check again.
  return { event, payload, delivery } as Delivery;
};

const join = (chunks: ReadonlyArray<Uint8Array>, total: number) => {
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

class TooLarge {
  readonly _tag = "TooLarge";
}

/** The body's exact bytes, or `TooLarge` past `limit`. */
const readBody = (request: HttpServerRequest.HttpServerRequest, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.byteLength;
        if (total > limit) {
          return Effect.fail(new TooLarge());
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.map(() => join(chunks, total)),
    );
  });

const status = (code: number) => HttpServerResponse.empty({ status: code });

const toResponse = (value: unknown): HttpServerResponse.HttpServerResponse =>
  value === undefined
    ? status(200)
    : HttpServerResponse.isHttpServerResponse(value)
      ? value
      : HttpServerResponse.jsonUnsafe(value);

/**
 * A GitHub webhook as a route at `path`. Each delivery is checked against `X-Hub-Signature-256`
 * over its exact bytes before anything parses it: a missing or wrong signature is a 401, a body
 * that is not JSON a 415, one past the limit a 413. Inbound only: answering on GitHub is the
 * app's own call. The route keeps no state; dispatch with the delivery as `idempotencyKey` so a
 * redelivery runs no second turn.
 *
 * ```ts
 * export default GitHub.webhook("/channels/github", {
 *   secret: Config.Redacted("GITHUB_WEBHOOK_SECRET"),
 *   handle: (delivery) => ...,
 * });
 * ```
 */
export const webhook = <E, R>(path: `/${string}`, options: WebhookOptions<E, R>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const limit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        return yield* Effect.die(new TypeError("bodyLimit must be a positive integer."));
      }
      const secret = Config.isConfig(options.secret) ? yield* options.secret : options.secret;
      if (Redacted.value(secret) === "") {
        return yield* Effect.die(new TypeError("GitHub.webhook needs a secret."));
      }
      const key = yield* Effect.promise(() => importKey(Redacted.value(secret)));

      const handler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const header = (name: string) => request.headers[name];
        const refused = checkHeaders(header, limit);
        if (refused !== undefined) {
          return status(refused);
        }
        const body = yield* readBody(request, limit).pipe(Effect.result);
        if (body._tag === "Failure") {
          return status(body.failure._tag === "TooLarge" ? 413 : 400);
        }
        const delivery = yield* Effect.promise(() => deliveryOf(key, header, body.success));
        if (typeof delivery === "number") {
          return status(delivery);
        }
        return toResponse(yield* options.handle(delivery));
      });

      return HttpRouter.add("POST", path, respond(handler));
    }),
  );

/** The body's exact bytes, or `undefined` past `limit`. */
const readWebBody = async (request: Request, limit: number): Promise<Uint8Array | undefined> => {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  if (request.body === null) {
    return new Uint8Array();
  }
  const body: AsyncIterable<Uint8Array> = request.body;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > limit) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return join(chunks, total);
};

export interface HandlerOptions {
  /** The secret set on the GitHub webhook. */
  readonly secret: string;
  /** The largest body accepted, in bytes. Default 25 MiB, GitHub's own limit. */
  readonly bodyLimit?: number;
  /**
   * Gets every verified delivery but `ping`, which the handler answers. What it returns is the
   * answer: nothing is an empty 200, a `Response` passes through, anything else is JSON. What it
   * throws is a 500, with nothing of the error in the body.
   */
  // oxlint-disable-next-line quality/no-unknown-returns -- the caller's answer: any JSON, a Response or nothing.
  readonly handle: (delivery: Delivery) => Promise<unknown>;
}

const empty = (code: number) => new Response(null, { status: code });

/**
 * A GitHub webhook as a Web handler, `(request) => Promise<Response>`, to mount in any server.
 * It checks each delivery as `webhook` does (401 for a bad signature, 415 for a body that is not
 * JSON, 413 past the limit), then hands it to `handle`:
 *
 * ```ts
 * const github = GitHub.handler({
 *   secret: process.env.GITHUB_WEBHOOK_SECRET!,
 *   handle: async (delivery) => {
 *     const issue = GitHub.issueOf(delivery);
 *     if (delivery.event !== "issues" || issue === undefined) return;
 *     const run = await nest.dispatch(triage, { key: GitHub.key(issue), message, idempotencyKey: delivery.delivery });
 *     return { run: run.id };
 *   },
 * });
 * ```
 */
export const handler = (options: HandlerOptions): ((request: Request) => Promise<Response>) => {
  const limit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new TypeError("bodyLimit must be a positive integer.");
  }
  if (options.secret === "") {
    throw new TypeError("GitHub.handler needs a secret.");
  }
  const key = importKey(options.secret);
  return async (request) => {
    if (request.method !== "POST") {
      return empty(405);
    }
    const header = (name: string) => request.headers.get(name) ?? undefined;
    const refused = checkHeaders(header, limit);
    if (refused !== undefined) {
      return empty(refused);
    }
    const body = await readWebBody(request, limit).catch(() => null);
    if (body === null) {
      return empty(400);
    }
    if (body === undefined) {
      return empty(413);
    }
    const delivery = await deliveryOf(await key, header, body);
    if (typeof delivery === "number") {
      return empty(delivery);
    }
    let answer: unknown;
    try {
      answer = await options.handle(delivery);
    } catch {
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
    if (answer === undefined) {
      return empty(200);
    }
    // oxlint-disable-next-line @nkzw/no-instanceof -- a web `Response` has no brand but its class.
    return answer instanceof Response ? answer : Response.json(answer);
  };
};
