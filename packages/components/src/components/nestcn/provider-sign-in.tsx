"use client";

// Signing a provider in from the screen, for an agent that runs where there is no terminal to do
// it in: how, then the one thing to do now (a page to open, a code to bring back or to type
// there, a key), and how it ended. `<ProviderSignIn>` is all of it; its slots are for a layout of
// your own.
import { ArrowUpRightIcon, LogOutIcon } from "lucide-react";
import { createContext, use, useId, useMemo, useState } from "react";
import type { ComponentProps, SyntheticEvent, ReactNode } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { WorkingDots } from "@/components/nestcn/working";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SignInAnswer, SignInState, SignInStep } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

type Response = SignInAnswer["response"];

interface Actions {
  readonly onSignIn: (method: string) => void;
  /** Sends an answer. While its promise is pending no other can be sent. */
  readonly onAnswer: (answer: SignInAnswer) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly onSignOut?: (() => void) | undefined;
}

interface Context {
  readonly state: SignInState;
  readonly signedIn: boolean;
  readonly actions: Actions;
}

const SignInContext = createContext<Context | null>(null);

const useSignIn = (): Context => {
  const context = use(SignInContext);
  if (context === null) {
    throw new Error("ProviderSignIn components must be used within ProviderSignIn.Root.");
  }
  return context;
};

const isUnderWay = ({ phase }: SignInState) =>
  phase === "starting" || phase === "waiting" || phase === "verifying" || phase === "signing_out";

function Root({
  state,
  signedIn = false,
  onSignIn,
  onAnswer,
  onCancel,
  onSignOut,
  className,
  ...props
}: ComponentProps<"div"> &
  Actions & {
    state: SignInState;
    /** Whether it is signed in now. */
    signedIn?: boolean | undefined;
  }) {
  const context = useMemo(
    () => ({ state, signedIn, actions: { onSignIn, onAnswer, onCancel, onSignOut } }),
    [state, signedIn, onSignIn, onAnswer, onCancel, onSignOut],
  );
  return (
    <SignInContext value={context}>
      <div
        data-slot="provider-sign-in"
        data-phase={state.phase}
        className={cn("flex min-w-0 flex-col gap-3 text-[13px]", className)}
        {...props}
      />
    </SignInContext>
  );
}

/** How it stands: whose account it is (`children`), what is under way, why it failed. */
function Status({ children, className, ...props }: ComponentProps<"p">) {
  const { state, signedIn } = useSignIn();
  const busy: Partial<Record<SignInState["phase"], string>> = {
    starting: "Starting the sign-in",
    verifying: "Checking the sign-in",
    signing_out: "Signing out",
  };
  const { phase } = state;
  const doing = busy[phase];
  const wrong = phase === "failed" || phase === "waiting" ? state.message : undefined;
  return (
    <div role="status" data-slot="provider-sign-in-status" className="contents">
      {doing === undefined ? (
        isUnderWay(state) ? null : (
          <p className={cn("text-muted-foreground", className)} {...props}>
            {signedIn ? (children ?? "Signed in") : "Not signed in"}
          </p>
        )
      ) : (
        <p className={cn("flex items-center gap-2 text-muted-foreground", className)} {...props}>
          <WorkingDots />
          {doing}
        </p>
      )}
      {wrong === undefined ? null : <p className="text-destructive">{wrong}</p>}
    </div>
  );
}

/** The ways to sign in, while none is under way; and out, once in. */
function Methods({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { state, signedIn, actions } = useSignIn();
  if (isUnderWay(state)) {
    return null;
  }
  const { methods, canSignOut } = state;
  if (methods.length === 0 && !(signedIn && canSignOut)) {
    return signedIn ? null : (
      <p className="text-pretty text-muted-foreground">
        It cannot be signed in from here. Use its own program, on the machine it runs on.
      </p>
    );
  }
  return (
    <div
      data-slot="provider-sign-in-methods"
      className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}
      {...props}
    >
      {methods.map((method, index) => (
        <Button
          key={method.id}
          type="button"
          size="sm"
          variant={signedIn || index > 0 ? "outline" : "default"}
          title={method.description}
          onClick={() => actions.onSignIn(method.id)}
        >
          {methods.length > 1
            ? method.name
            : signedIn
              ? "Switch account"
              : `Sign in with ${method.name}`}
        </Button>
      ))}
      {signedIn && canSignOut && actions.onSignOut !== undefined ? (
        <Button type="button" size="sm" variant="ghost" onClick={actions.onSignOut}>
          <LogOutIcon aria-hidden />
          Sign out
        </Button>
      ) : null}
    </div>
  );
}

function PageLink({ url, children }: { readonly url: string; readonly children: ReactNode }) {
  return (
    <Button asChild size="sm">
      <a href={url} target="_blank" rel="noreferrer">
        {children}
        <ArrowUpRightIcon aria-hidden />
      </a>
    </Button>
  );
}

function CodeForm({
  label,
  sending,
  onCode,
}: {
  readonly label: string;
  readonly sending: boolean;
  readonly onCode: (code: string) => void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (code.trim() !== "" && !sending) {
      onCode(code.trim());
    }
  };
  return (
    <form onSubmit={submit} autoComplete="off" className="flex flex-col gap-1.5">
      <label htmlFor={id}>{label}</label>
      <div className="flex gap-2">
        <Input
          id={id}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          autoComplete="one-time-code"
          spellCheck={false}
          className="max-w-80 font-mono text-[13px] md:text-[13px]"
        />
        <Button type="submit" variant="outline" disabled={code.trim() === "" || sending}>
          Continue
        </Button>
      </div>
    </form>
  );
}

function CredentialsForm({
  fields,
  sending,
  onValues,
}: {
  readonly fields: Extract<SignInStep, { type: "credentials" }>["fields"];
  readonly sending: boolean;
  readonly onValues: (values: Readonly<Record<string, string>>) => void;
}) {
  const id = useId();
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const ready = fields.every(({ name }) => (values[name] ?? "").trim() !== "");
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (ready && !sending) {
      onValues(values);
    }
  };
  return (
    <form onSubmit={submit} autoComplete="off" className="flex max-w-96 flex-col gap-3">
      {fields.map(({ name, label, secret }) => (
        <div key={name} className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-${name}`}>{label}</label>
          <Input
            id={`${id}-${name}`}
            name={name}
            type={secret ? "password" : "text"}
            autoComplete="off"
            data-1p-ignore
            data-lpignore="true"
            spellCheck={false}
            value={values[name] ?? ""}
            onChange={(event) => setValues({ ...values, [name]: event.target.value })}
            className="font-mono text-[13px] md:text-[13px]"
          />
        </div>
      ))}
      <Button type="submit" size="sm" disabled={!ready || sending} className="self-start">
        Sign in
      </Button>
    </form>
  );
}

/** The one thing to do now, while it waits for the person. */
function Step({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { state, actions } = useSignIn();
  const [sending, setSending] = useState(false);
  const { interaction: step, flow } = state;
  if (state.phase !== "waiting" || step === undefined || flow === undefined) {
    return null;
  }
  // What was typed stays until the step goes: an answer may not get there, or be refused.
  const send = async (response: Response) => {
    setSending(true);
    try {
      await actions.onAnswer({ flow, interaction: step.id, response });
    } catch {
      // Whoever was to send it says why it was not.
    } finally {
      setSending(false);
    }
  };
  const answer = (response: Response) => void send(response);
  return (
    <div
      // Another step is another form: nothing typed into the last one stays.
      key={step.id}
      data-slot="provider-sign-in-step"
      className={cn("flex min-w-0 flex-col items-start gap-3", className)}
      {...props}
    >
      {step.type === "credentials" ? (
        <CredentialsForm
          fields={step.fields}
          sending={sending}
          onValues={(values) => answer({ type: "credentials", values })}
        />
      ) : step.type === "deviceCode" ? (
        <>
          <p className="text-muted-foreground">Open the page, on any device, and type this code:</p>
          <p className="flex items-center gap-2">
            <code className="font-mono text-xl font-medium tracking-widest select-all">
              {step.userCode}
            </code>
            <CopyButton text={step.userCode} label="Copy the code" />
          </p>
          <PageLink url={step.url}>Open the page</PageLink>
        </>
      ) : step.requiresConsent ? (
        <Button
          size="sm"
          disabled={sending}
          onClick={() => answer({ type: "browser", action: "accept" })}
        >
          Go to the sign-in page
        </Button>
      ) : (
        <>
          <PageLink url={step.url}>Open the sign-in page</PageLink>
          {step.acceptsCode ? (
            <CodeForm
              label="Paste the code it shows at the end"
              sending={sending}
              onCode={(code) => answer({ type: "code", code })}
            />
          ) : (
            <p className="text-muted-foreground">Finish there. This goes on by itself.</p>
          )}
        </>
      )}
    </div>
  );
}

function Cancel({ className, ...props }: Omit<ComponentProps<typeof Button>, "onClick">) {
  const { state, actions } = useSignIn();
  return state.phase === "starting" || state.phase === "waiting" || state.phase === "verifying" ? (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn("-ml-2.5 self-start text-muted-foreground", className)}
      onClick={actions.onCancel}
      {...props}
    >
      Cancel
    </Button>
  ) : null;
}

/** All of it, in one column. `children` say whose account it is, once it is signed in. */
function SignIn({ children, ...props }: ComponentProps<typeof Root>) {
  return (
    <Root {...props}>
      <Status>{children}</Status>
      <Methods />
      <Step />
      <Cancel />
    </Root>
  );
}

SignIn.displayName = "ProviderSignIn";
Root.displayName = "ProviderSignIn.Root";
Status.displayName = "ProviderSignIn.Status";
Methods.displayName = "ProviderSignIn.Methods";
Step.displayName = "ProviderSignIn.Step";
Cancel.displayName = "ProviderSignIn.Cancel";

export const ProviderSignIn = Object.assign(SignIn, { Root, Status, Methods, Step, Cancel });
