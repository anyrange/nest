"use client";

// An agent needs a key it must not see. The value goes to whoever runs the tool; the card says
// where it goes and never shows it again.
import { EyeIcon, EyeOffIcon, KeyRoundIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface SecretField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string | undefined;
  /** `false` for a value that may be seen while it is typed, such as an email. */
  readonly secret?: boolean | undefined;
}

export function SecretRequest({
  title,
  reason,
  fields,
  destination,
  link,
  onSubmit,
  onDecline,
  className,
  ...props
}: Omit<ComponentProps<"form">, "title" | "children" | "onSubmit"> & {
  title: ReactNode;
  /** What it is for, in the agent's words. */
  reason?: ReactNode;
  fields: ReadonlyArray<SecretField>;
  /** Where the value goes, such as "Kept in this machine's keychain. The agent never sees it." */
  destination: ReactNode;
  /** Where to get one. */
  link?: { readonly href: string; readonly label: string } | undefined;
  onSubmit: (values: Readonly<Record<string, string>>) => void | Promise<void>;
  onDecline: () => void | Promise<void>;
}) {
  const id = useId();
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = fields.every((field) => (values[field.name] ?? "") !== "");
  const settle = async (send: () => void | Promise<void>) => {
    setBusy(true);
    setFailed(false);
    try {
      await send();
      setValues({});
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      data-slot="secret-request"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) {
          void settle(() => onSubmit(values));
        }
      }}
      className={cn("min-w-0 rounded-2xl border border-border bg-background text-sm", className)}
      {...props}
    >
      <div className="flex min-w-0 gap-2.5 px-4 pt-3.5">
        <KeyRoundIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h3 className="leading-5 font-medium">{title}</h3>
          {reason === undefined ? null : (
            <p className="mt-0.5 leading-relaxed text-pretty text-muted-foreground">{reason}</p>
          )}
        </div>
      </div>
      <div className="flex flex-col gap-3 px-4 pt-3">
        {fields.map((field) => {
          const secret = field.secret !== false;
          return (
            <div key={field.name} className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-${field.name}`} className="text-[13px]">
                {field.label}
              </label>
              <div className="relative">
                <input
                  id={`${id}-${field.name}`}
                  name={field.name}
                  type={secret && !shown ? "password" : "text"}
                  // Not a login: nothing should offer to save it.
                  autoComplete="off"
                  data-1p-ignore
                  data-lpignore="true"
                  spellCheck={false}
                  disabled={busy}
                  placeholder={field.placeholder}
                  value={values[field.name] ?? ""}
                  onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
                  className="h-9 w-full rounded-lg border border-input bg-transparent px-3 font-mono text-[13px] outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 not-last:pr-10"
                />
                {secret ? (
                  <button
                    type="button"
                    aria-label={shown ? "Hide the value" : "Show the value"}
                    aria-pressed={shown}
                    onClick={() => setShown((was) => !was)}
                    className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    {shown ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {destination}
          {link === undefined ? null : (
            <>
              {" "}
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                className="text-foreground underline decoration-foreground/30 underline-offset-3 hover:decoration-foreground"
              >
                {link.label}
              </a>
            </>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3.5">
        <Button size="sm" type="submit" disabled={!ready || busy}>
          Send
        </Button>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => void settle(onDecline)}
          className="ml-auto"
        >
          Decline
        </Button>
        {failed ? (
          <p role="alert" className="basis-full text-xs text-destructive">
            It was not received. Try again.
          </p>
        ) : null}
      </div>
    </form>
  );
}
