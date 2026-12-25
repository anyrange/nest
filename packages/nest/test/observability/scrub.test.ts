// What must not be kept, and what must; and which errors are one issue.
import { assert, describe, it } from "@effect/vitest";

import * as Fingerprint from "@nest/observability/Fingerprint";
import * as Scrub from "@nest/observability/Scrub";

import { failure, log, span } from "./records.ts";

const scrubber = Scrub.make();
const KEY = "sk-ant-api03-AbCdEf123456GhIjKl";

describe("scrub", () => {
  it("takes credentials out of texts, and leaves the words around them", () => {
    for (const [given, clean] of [
      [`key ${KEY} refused`, "key [redacted] refused"],
      ["Authorization: Bearer abcdefgh12345678", "Authorization: Bearer [redacted]"],
      ["GET /x?page=2&access_token=abc123&q=hi", "GET /x?page=2&access_token=[redacted]&q=hi"],
      ["postgres://ann:hunter2@db/app", "postgres://[redacted]@db/app"],
      [String.raw`{"password":"a \"b\" c","n":1}`, '{"password":"[redacted]","n":1}'],
      // JSON in JSON, and one that was cut off.
      [
        String.raw`{\"apiKey\":\"a \\\"b\\\" c\",\"n\":1}`,
        String.raw`{\"apiKey\":\"[redacted]\",\"n\":1}`,
      ],
      ['secret="abc def', 'secret="[redacted]"'],
      ["paid with 4242 4242 4242 4242 today", "paid with [redacted] today"],
    ] as const) {
      assert.strictEqual(scrubber.text(given), clean);
    }
  });

  it("leaves ids, times, numbers and tokens that are counted", () => {
    for (const text of [
      "0af7651916cd43dd8448eb211c80319c b7ad6b7169203331",
      "run_01kd3xq2n8fz thr_01kd3xq2n8fzab7c",
      "1767323045678901234 1767323045678",
      // Sixteen digits a card could have, whose last does not check.
      "4242 4242 4242 4241",
      "max_tokens: 4096, input_tokens=12",
      "550e8400-e29b-41d4-a716-446655440000",
      "mail ann@example.com",
      "/srv/app/node_modules/.pnpm/effect@4.2.1/node_modules/effect/dist/Effect.js:12:3",
    ]) {
      assert.strictEqual(scrubber.text(text), text);
    }
  });

  it("goes by an attribute's name, however it is written, and not a count of tokens", () => {
    const kept = {
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 7,
      "gen_ai.token.type": "input",
      "gen_ai.request.max_tokens": 4096,
      "http.route": "/token",
    };
    const secret = {
      "http.request.header.authorization": "abc",
      "X-Api-Key": "abc",
      dbPassword: "abc",
      refresh_token: "abc",
      cookie: ["a", "b"],
      nested: { clientSecret: "abc" },
    };
    const clean = scrubber.attributes({ ...kept, ...secret });
    assert.deepInclude(clean, kept);
    assert.notInclude(JSON.stringify(clean), "abc");
    assert.strictEqual(clean["cookie"], "[redacted]");
  });

  it("goes over every text of a record, and the host's own patterns too", () => {
    const own = Scrub.make([/[\w.]+@[\w.]+/]);
    const record = own.record(
      span(1, {
        ...failure("Error", `no ${KEY} of ann@example.com`, `Error: ${KEY}\n at x`),
        name: `GET ${KEY}`,
        attributes: { url: `/x?token=${KEY}` },
        resource: { "service.name": "api", argv: [KEY] },
        links: [{ traceId: "a", spanId: "b", attributes: { k: KEY } }],
      }),
    );
    const text = JSON.stringify(record, (_, value: unknown) =>
      typeof value === "bigint" ? String(value) : value,
    );
    assert.notInclude(text, "sk-ant");
    assert.notInclude(text, "example.com");
    assert.notInclude(JSON.stringify(own.record({ ...log(1, KEY), timeNs: 0n }).signal), KEY);
  });

  it("takes no long over a long text", () => {
    const began = performance.now();
    for (const piece of ["a", "a-", "token", '"', "=", "x://", "1 ", "key=", 'key="\\', "/a"]) {
      scrubber.text(piece.repeat(200_000 / piece.length));
      Fingerprint.normalize(piece.repeat(200_000 / piece.length));
    }
    assert.isBelow(performance.now() - began, 2000);
  });
});

describe("fingerprint", () => {
  const issueOf = (message: string, stack?: string, service = "api") =>
    Fingerprint.ofSpan(span(1, failure("Error", message, stack)), service)?.issue;

  it("puts together errors that differ by numbers, ids, paths and quoted text alone", () => {
    for (const [one, other] of [
      ["timeout after 30s", "timeout after 5s"],
      [
        "no user 550e8400-e29b-41d4-a716-446655440000",
        "no user 650e8400-e29b-41d4-a716-446655440001",
      ],
      ["no such run run_01kd3xq2n8fz", "no such run run_01kd3zzzzzz9"],
      ["ENOENT: '/tmp/a/b.txt'", "ENOENT: '/var/c.txt'"],
      ["cannot open /tmp/a/b", "cannot open /home/x/y/z"],
    ] as const) {
      assert.strictEqual(issueOf(one), issueOf(other), one);
    }
    assert.notStrictEqual(issueOf("timeout"), issueOf("refused"));
    assert.notStrictEqual(issueOf("timeout"), issueOf("timeout", undefined, "web"));
  });

  it("goes by the caller's own frames, not by lines nor by packages", () => {
    const stack = (own: string, line: number, pkg = "effect") =>
      [
        "Error: x",
        `    at run (/app/node_modules/${pkg}/dist/index.js:${line}:1)`,
        `    at ${own} (file:///app/src/pay.ts:${line}:3)`,
        "    at node:internal/process/task_queues:95:5",
      ].join("\n");
    assert.strictEqual(issueOf("x", stack("pay", 1)), issueOf("x", stack("pay", 90, "other")));
    assert.notStrictEqual(issueOf("x", stack("pay", 1)), issueOf("x", stack("refund", 1)));
    const seen = Fingerprint.ofSpan(span(1, failure("Error", "x", stack("pay", 1))), "api");
    assert.strictEqual(seen?.culprit, "pay (app/src/pay.ts)");
  });
});
