import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHub from "@nest/channel-github";
import * as Nest from "@nest/core/Nest";
import { scriptedEffect } from "../src/testing.ts";
import issueAgent, { comments } from "./fixtures/project/agents/issue/agent.ts";
import { PROJECT, readJson, serveApp, projectLayer } from "./helpers.ts";

const SECRET = "It's a Secret to Everybody";

const channel = GitHub.webhook("/channels/github", {
  secret: Redacted.make(SECRET),
  bodyLimit: 4096,
  handle: (delivery) =>
    Effect.gen(function* () {
      const issue = GitHub.issueOf(delivery);
      if (delivery.event !== "issues" || delivery.payload.action !== "opened" || !issue) {
        return { ignored: delivery.event };
      }
      const run = yield* Nest.dispatch(issueAgent, {
        key: GitHub.key(issue),
        message: `comment ${delivery.payload.issue.title}`,
        data: { repo: `${issue.owner}/${issue.repo}`, number: issue.number },
        idempotencyKey: delivery.delivery,
      });
      return { run: run.id };
    }),
});

const issueOpened = (title: string, number: number) =>
  JSON.stringify({
    action: "opened",
    issue: { number, title },
    repository: { name: "nest", owner: { login: "acme" } },
  });

const signature = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const request = (
  body: string,
  options: {
    readonly event?: string;
    readonly delivery?: string;
    readonly secret?: string | null;
    readonly headers?: Record<string, string>;
  } = {},
) =>
  new Request("http://nest/channels/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": options.event ?? "issues",
      "x-github-delivery": options.delivery ?? randomUUID(),
      ...(options.secret === null
        ? {}
        : { "x-hub-signature-256": signature(body, options.secret ?? SECRET) }),
      ...options.headers,
    },
    body,
  });

/** Comments with the agent's tool, which says where the comment went. */
const commenter = () =>
  scriptedEffect((turn) =>
    Effect.gen(function* () {
      const body = turn.prompt.split("\n").at(-1)?.slice(8) ?? "";
      return (yield* turn.callTool("comment", { body })).text;
    }),
  );

const nestWith = (harness: ReturnType<typeof commenter>, directory?: string) =>
  projectLayer({
    root: PROJECT,
    config: { harnesses: { s: harness.harness }, models: ["s"] },
    ...(directory === undefined ? {} : { database: join(directory, "nest.db") }),
  });

const someIssue = () => Math.floor(Math.random() * 1e9) + 1;

describe("GitHub channel", () => {
  it.live(
    "a signed delivery dispatches with the issue as creation data; a redelivery runs no second turn",
    () => {
      const harness = commenter();
      const delivery = randomUUID();
      const number = someIssue();
      const title = `Crash ${delivery}`;
      const body = issueOpened(title, number);
      const directory = mkdtempSync(join(tmpdir(), "nest-github-"));
      return Effect.gen(function* () {
        const runId = yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const send = yield* serveApp(channel);
          const first = yield* send(request(body, { delivery }));
          assert.strictEqual(first.status, 200);
          const { run } = yield* readJson(first);
          const started = Option.getOrThrow(yield* nest.run(run));
          // The tool posted to the issue the delivery named; the model only wrote the body.
          assert.strictEqual((yield* started.await).text, `Commented on acme/nest#${number}.`);
          assert.deepInclude(comments, { repo: "acme/nest", number, body: title });

          // GitHub redelivers with the same delivery ID: same run, no new turn.
          const again = yield* send(request(body, { delivery }));
          assert.deepStrictEqual(yield* readJson(again), { run });
          assert.strictEqual(harness.prompts.length, 1);
          return run as string;
        }).pipe(Effect.scoped, Effect.provide(nestWith(harness, directory)));

        // After a restart too: the key is in the store.
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const send = yield* serveApp(channel);
          const third = yield* send(request(body, { delivery }));
          const { run } = yield* readJson(third);
          assert.strictEqual(run, runId);
          const started = Option.getOrThrow(yield* nest.run(run));
          assert.strictEqual((yield* started.await).text, `Commented on acme/nest#${number}.`);
          assert.strictEqual(harness.prompts.length, 1);
        }).pipe(Effect.scoped, Effect.provide(nestWith(harness, directory)));
      });
    },
  );

  it.live("verifies the exact bytes before anything is parsed", () => {
    const harness = commenter();
    return Effect.gen(function* () {
      const send = yield* serveApp(channel);
      const body = issueOpened("x", someIssue());
      const status = (req: Request) => Effect.map(send(req), (response) => response.status);

      assert.strictEqual(yield* status(request(body, { secret: null })), 401);
      assert.strictEqual(yield* status(request(body, { secret: "wrong" })), 401);
      // A signature over other bytes.
      assert.strictEqual(
        yield* status(
          new Request("http://nest/channels/github", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-github-event": "issues",
              "x-github-delivery": "d",
              "x-hub-signature-256": signature(body),
            },
            body: `${body} `,
          }),
        ),
        401,
      );
      // Not JSON: 415, before the signature is looked at.
      assert.strictEqual(
        yield* status(request(body, { headers: { "content-type": "text/plain" } })),
        415,
      );
      // Past the body limit, by its header or by its bytes.
      const large = JSON.stringify({ padding: "x".repeat(5000) });
      assert.strictEqual(yield* status(request(large)), 413);
      // Signed, but not a JSON object, or without a delivery ID.
      assert.strictEqual(yield* status(request("[1]")), 400);
      assert.strictEqual(yield* status(request("{", {})), 400);
      assert.strictEqual(harness.prompts.length, 0);
    }).pipe(Effect.scoped, Effect.provide(nestWith(harness)));
  });

  it.live("ping is answered, other events reach the handler", () => {
    const harness = commenter();
    return Effect.gen(function* () {
      const send = yield* serveApp(channel);
      const ping = yield* send(
        request(JSON.stringify({ zen: "Keep it logically awesome." }), { event: "ping" }),
      );
      assert.strictEqual(ping.status, 200);
      assert.strictEqual(yield* Effect.promise(() => ping.text()), "");
      const star = yield* send(request(JSON.stringify({ action: "created" }), { event: "star" }));
      assert.deepStrictEqual(yield* readJson(star), { ignored: "star" });
    }).pipe(Effect.scoped, Effect.provide(nestWith(harness)));
  });

  it("thread keys round-trip", () => {
    const id = GitHub.key({ owner: "acme", repo: "my repo", number: 12 });
    assert.strictEqual(id, "github:acme/my%20repo#12");
    assert.deepStrictEqual(GitHub.parseKey(id), {
      owner: "acme",
      repo: "my repo",
      number: 12,
    });
    assert.isUndefined(GitHub.parseKey("github:acme/nest#0"));
    assert.isUndefined(GitHub.parseKey("slack:C123"));
    assert.isUndefined(GitHub.parseKey("github:acme/%zz#1"));
  });

  it("finds the issue or pull request of a delivery, and none in a payload without one", () => {
    const delivery = (payload: unknown) =>
      ({ event: "issues", payload, delivery: "d" }) as GitHub.Delivery;
    const repository = { name: "nest", owner: { login: "acme" } };
    assert.deepStrictEqual(GitHub.issueOf(delivery({ repository, issue: { number: 3 } })), {
      owner: "acme",
      repo: "nest",
      number: 3,
    });
    assert.deepStrictEqual(
      GitHub.issueOf(delivery({ repository, pull_request: { number: 4 } }))?.number,
      4,
    );
    assert.isUndefined(GitHub.issueOf(delivery({ repository })));
    assert.isUndefined(
      GitHub.issueOf(delivery({ repository: { name: "nest" }, issue: { number: 3 } })),
    );
  });

  it("gives a delivery as signals, named by the issue's key", () => {
    const repository = { name: "nest", owner: { login: "acme" } };
    const namesOf = (event: string, rest: Readonly<{ [field: string]: unknown }>) => {
      const payload: unknown = { repository, sender: { login: "ann" }, ...rest };
      return GitHub.signalsOf({ event, payload, delivery: "d1" } as GitHub.Delivery);
    };
    const pull_request = { number: 4, merged: true, html_url: "u", head: { sha: "abc" } };
    const merged = namesOf("pull_request", { action: "closed", pull_request });
    assert.deepStrictEqual(merged[0], {
      name: "github:acme/nest#4:merged",
      id: "d1:github:acme/nest#4:merged",
      payload: { url: "u", sha: "abc", by: "ann" },
    });
    assert.strictEqual(merged[1]?.name, "github:acme/nest#4:closed");
    assert.deepStrictEqual(
      namesOf("check_suite", {
        action: "completed",
        check_suite: {
          conclusion: "success",
          head_sha: "abc",
          pull_requests: [{ number: 4 }, { number: 5 }],
          app: { name: "CI" },
        },
      }).map(({ name, payload }) => [name, payload]),
      [4, 5].map((number) => [
        `github:acme/nest#${number}:checks`,
        { conclusion: "success", sha: "abc", app: "CI" },
      ]),
    );
    const review = { state: "approved", body: null, html_url: "r", user: { login: "bob" } };
    assert.deepStrictEqual(
      namesOf("pull_request_review", { action: "submitted", pull_request, review })[0]?.payload,
      { state: "approved", body: "", url: "r", by: "bob" },
    );
    assert.deepStrictEqual(
      namesOf("deployment_status", {
        deployment_status: { state: "success", environment: "staging", target_url: null },
      }).map(({ name }) => name),
      ["github:acme/nest:deployed"],
    );
    assert.deepStrictEqual(
      namesOf("deployment_status", { deployment_status: { state: "pending" } }),
      [],
    );
    assert.deepStrictEqual(namesOf("pull_request", { action: "opened", pull_request }), []);
  });
});
