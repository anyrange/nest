# Channels

Channels verify inbound webhook payloads on raw request bytes and turn them into typed deliveries for `dispatch`.

## GitHub (`@anyrange/nest/github`)

### Plain API (`GitHub.handler`)

Returns a standard Web `(Request) => Promise<Response>` handler:

```ts
import * as GitHub from "@anyrange/nest/github";

const github = GitHub.handler({
  secret: process.env.GITHUB_WEBHOOK_SECRET!,
  handle: async (delivery) => {
    const issue = GitHub.issueOf(delivery);

    if (delivery.event !== "issues" || delivery.payload.action !== "opened" || !issue) {
      return { ignored: delivery.event };
    }

    const run = await nest.dispatch(triage, {
      key: GitHub.key(issue),
      message: delivery.payload.issue.title,
      data: issue,
      idempotencyKey: delivery.delivery,
    });

    return { run: run.id };
  },
});
```

### Effect API (`GitHub.webhook`)

Returns an `effect/http` route layer for `app.ts` / `Http.serve`:

```ts
// channels/github.ts
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Nest from "@anyrange/nest/effect";
import * as GitHub from "@anyrange/nest/github";
import triage from "../presets/triage/preset.ts";

export const github = GitHub.webhook("/channels/github", {
  secret: Config.Redacted("GITHUB_WEBHOOK_SECRET"),
  handle: (delivery) =>
    Effect.gen(function* () {
      const issue = GitHub.issueOf(delivery);

      if (delivery.event !== "issues" || delivery.payload.action !== "opened" || !issue) {
        return { ignored: delivery.event };
      }

      const run = yield* Nest.dispatch(triage, {
        key: GitHub.key(issue),
        message: delivery.payload.issue.title,
        data: issue,
        idempotencyKey: delivery.delivery,
      });

      return { run: run.id };
    }),
});
```

Mount it in `app.ts` with `Layer.mergeAll(routes, github)`.

### Helpers

| Export                       | Behavior                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GitHub.IssueRef`            | Effect Schema `{ owner: string, repo: string, number: number }`                                                |
| `GitHub.issueOf(delivery)`   | Extracts an `IssueRef` for issue or pull request deliveries, or `undefined`                                    |
| `GitHub.key(ref)`            | Formats `github:<owner>/<repo>#<number>`, a thread key: one thread per issue                                   |
| `GitHub.parseKey(key)`       | Parses a key back into an `IssueRef`, or `undefined`                                                           |
| `GitHub.signalsOf(delivery)` | What happened, as [signals](../guide/follows.md#from-github) for `nest.signal`: merged, closed, checks, review |

### Verification and responses

- **Signature**: Checks `X-Hub-Signature-256` (HMAC-SHA256, constant time) over the raw request body before JSON parsing.
- **Status codes**:
  - `413` — body or `Content-Length` exceeds `bodyLimit` (default 25 MiB)
  - `415` — `Content-Type` is not `application/json`
  - `401` — missing or invalid signature (`handle` is not called)
  - `400` — invalid JSON object or missing `X-GitHub-Event` / `X-GitHub-Delivery`
  - `200` — `ping` events are answered automatically
- **Types**: `delivery.payload` is narrowed by `delivery.event` (`@octokit/webhooks-types`).
- **Return values**: Returning `undefined` sends an empty `200`; returning a `Response` sends it as-is; any other value is serialized as JSON. Uncaught errors return `500` (plain) or go through `Http.respond` (Effect).
- **Dispatch async**: GitHub expects a response within 10 seconds—dispatch and return `{ run: run.id }` without awaiting `run.wait()`, and pass `delivery.delivery` as `idempotencyKey` to deduplicate redeliveries.
- **Inbound only**: Posting comments or reviews back to GitHub is handled by your own tools or routes.

### Local testing

```sh
GITHUB_WEBHOOK_SECRET=dev-secret nest serve --root examples/project --port 4317

SIG=$(openssl dgst -sha256 -hmac dev-secret -r < issue.json | cut -d' ' -f1)
curl -X POST http://127.0.0.1:4317/channels/github \
  -H 'content-type: application/json' \
  -H 'x-github-event: issues' \
  -H 'x-github-delivery: 11111111-2222-3333-4444-555555555555' \
  -H "x-hub-signature-256: sha256=$SIG" \
  --data-binary @issue.json
```

Adapted from [Flue](https://github.com/withastro/flue) (Apache 2.0).
