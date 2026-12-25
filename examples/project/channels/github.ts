import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import * as Nest from "nest/effect";
import * as GitHub from "nest/github";

import triage from "../presets/triage/preset.ts";

/**
 * Triages every opened issue. The route verifies the delivery, then this dispatches with the
 * delivery ID as the idempotency key, so a redelivery gets the same run and no second turn. The
 * issue becomes the thread's creation data, which `comment_on_issue` posts to.
 */
export const github = GitHub.webhook("/channels/github", {
  secret: Config.Redacted("GITHUB_WEBHOOK_SECRET"),
  handle: (delivery) =>
    Effect.gen(function* () {
      const issue = GitHub.issueOf(delivery);
      if (delivery.event !== "issues" || delivery.payload.action !== "opened" || !issue) {
        return { ignored: delivery.event };
      }
      const { payload } = delivery;
      const run = yield* Nest.dispatch(triage, {
        key: GitHub.key(issue),
        message: `${payload.issue.title}\n\n${payload.issue.body ?? ""}`,
        data: issue,
        idempotencyKey: delivery.delivery,
        actor: { kind: "service", id: "github", label: delivery.payload.sender.login },
      });
      // GitHub wants an answer within ten seconds: acknowledge, do not wait.
      return { run: run.id };
    }),
});
