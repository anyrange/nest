import { useState } from "react";

import { ProviderSignIn } from "@/components/nestcn/provider-sign-in";
import { RedactedText } from "@/components/nestcn/redacted-text";
import type { SignInState, SignInStep } from "@/lib/providers-page";

const idle: SignInState = {
  phase: "idle",
  methods: [
    { id: "account", name: "Claude subscription" },
    { id: "key", name: "API key" },
  ],
  canSignOut: true,
};

const steps: Readonly<Record<string, SignInStep>> = {
  account: {
    type: "browser",
    id: "1",
    url: "https://example.com/sign-in",
    requiresConsent: false,
    acceptsCode: true,
  },
  key: { type: "credentials", id: "1", fields: [{ name: "key", label: "API key", secret: true }] },
};

function WithACode() {
  const [state, setState] = useState(idle);
  return (
    <ProviderSignIn
      state={state}
      signedIn={state.phase === "succeeded"}
      onSignIn={(method) =>
        setState({ ...idle, phase: "waiting", flow: "1", interaction: steps[method] })
      }
      onAnswer={() => {
        setState({ ...idle, phase: "verifying" });
        setTimeout(() => setState({ ...idle, phase: "succeeded" }), 900);
      }}
      onCancel={() => setState(idle)}
      onSignOut={() => setState(idle)}
    >
      <span>
        Signed in as <RedactedText value="ada@example.com" label="email" />
      </span>
    </ProviderSignIn>
  );
}

const nothing = () => {};

const OnAnotherDevice = () => (
  <ProviderSignIn
    state={{
      ...idle,
      phase: "waiting",
      flow: "1",
      interaction: {
        type: "deviceCode",
        id: "1",
        url: "https://example.com/device",
        userCode: "WDJB-MJHT",
      },
    }}
    onSignIn={nothing}
    onAnswer={nothing}
    onCancel={nothing}
  />
);

const WithGoogle = () => (
  <ProviderSignIn
    state={{ ...idle, methods: [{ id: "google", name: "Google account" }] }}
    onSignIn={nothing}
    onAnswer={nothing}
    onCancel={nothing}
  />
);

const Failed = () => (
  <ProviderSignIn
    state={{ ...idle, phase: "failed", message: "The code was not taken. Start again." }}
    onSignIn={nothing}
    onAnswer={nothing}
    onCancel={nothing}
  />
);

export default {
  "A page, and the code it ends with": WithACode,
  "A code to type on any device": OnAnotherDevice,
  "One way to sign in": WithGoogle,
  "It failed": Failed,
};
