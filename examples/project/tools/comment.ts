import { fileURLToPath } from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { Tool } from "nest/effect";
import type * as GitHub from "nest/github";

/**
 * Comments on one issue. The issue is the thread's creation data, which the GitHub channel
 * recorded from the delivery; the model writes only the body. With `GITHUB_TOKEN` set the comment
 * is posted; without it, it is appended to `.nest/outbox.jsonl`.
 */
export const commentOnIssue = (issue: GitHub.IssueRef) =>
  Tool.make("comment_on_issue", {
    description: `Posts a comment on ${issue.owner}/${issue.repo}#${issue.number}, the issue this thread is about.`,
    input: Schema.Struct({ body: Schema.String.check(Schema.isMinLength(1)) }),
    run: ({ body }) =>
      Effect.gen(function* () {
        const token = process.env["GITHUB_TOKEN"];
        if (token === undefined || token === "") {
          const fs = yield* FileSystem.FileSystem;
          const store = fileURLToPath(new URL("../.nest/", import.meta.url));
          yield* fs.makeDirectory(store, { recursive: true });
          yield* fs.writeFileString(
            `${store}outbox.jsonl`,
            `${JSON.stringify({ ...issue, body })}\n`,
            {
              flag: "a",
            },
          );
          return `Queued the comment on ${issue.owner}/${issue.repo}#${issue.number} (no GITHUB_TOKEN).`;
        }
        const client = yield* HttpClient.HttpClient;
        yield* HttpClientRequest.post(
          `https://api.github.com/repos/${issue.owner}/${issue.repo}/issues/${issue.number}/comments`,
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
          HttpClientRequest.bodyJsonUnsafe({ body }),
          client.execute,
          Effect.flatMap((response) =>
            response.status === 201
              ? Effect.void
              : Effect.fail(`GitHub answered ${response.status}.`),
          ),
        );
        return `Commented on ${issue.owner}/${issue.repo}#${issue.number}.`;
      }),
  });
