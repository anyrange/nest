// What can be done about an issue: each needs a token that may use this Nest, not only read it.
import { useEffect, useRef, useState } from "react";

import type { Issue } from "@nest/observability/Schemas";

import { toNestError } from "@nest/core/plain";
import type { NestError } from "@nest/core/plain";
import { useSession } from "./session.tsx";

export const useIssueActions = () => {
  const { client, reload } = useSession();
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<NestError>();
  const controller = useRef<AbortController>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  const act = (action: "resolve" | "reopen" | "ignore") => async (issue: Pick<Issue, "id">) => {
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    setBusyId(issue.id);
    setError(undefined);
    try {
      await client[action](issue.id, { signal });
      reload();
    } catch (error_) {
      if (!signal.aborted) {
        setError(toNestError(error_));
      }
    }
    if (!signal.aborted) {
      setBusyId(undefined);
    }
  };
  return {
    busyId,
    error,
    onResolve: (issue: Pick<Issue, "id">) => void act("resolve")(issue),
    onReopen: (issue: Pick<Issue, "id">) => void act("reopen")(issue),
    onIgnore: (issue: Pick<Issue, "id">) => void act("ignore")(issue),
  };
};

/** What to do about a token that may only read. */
export const adviceOf = (error: NestError): string | undefined =>
  error.reason === "unauthorized"
    ? "To change an issue, sign in with a token that may use this Nest: nest token add console --access use"
    : undefined;
