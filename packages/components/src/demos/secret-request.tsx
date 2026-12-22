import { useState } from "react";

import { SecretRequest } from "@/components/nestcn/secret-request";

function Key() {
  const [done, setDone] = useState<string>();
  return done === undefined ? (
    <SecretRequest
      title="A Sentry token is needed"
      reason="To read the issue you linked."
      fields={[{ name: "token", label: "Auth token", placeholder: "sntrys_" }]}
      destination="Kept in this machine's keychain. The agent gets a reference, never the value."
      link={{ href: "https://docs.sentry.io/account/auth-tokens/", label: "Create a token" }}
      onSubmit={() => setDone("Received.")}
      onDecline={() => setDone("Declined.")}
    />
  ) : (
    <button
      type="button"
      onClick={() => setDone(undefined)}
      className="text-[13px] text-muted-foreground"
    >
      {done} Ask again
    </button>
  );
}

export default { "One key": Key };
