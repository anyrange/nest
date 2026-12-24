"use client";

// The variables a program runs with. A plain one is shown; a secret is given once and never comes
// back: the row says that it is kept, and it can be given anew.
import { LockIcon, PlusIcon, XIcon } from "lucide-react";
import { createContext, use, useId, useMemo, useState } from "react";
import type { ComponentProps, SyntheticEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EnvInput, EnvValue } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names that say that their value is not to be seen. */
const SECRET = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH/i;

/** What a person changed, by name: `null` for one to take away. */
export type EnvChanges = Readonly<Record<string, EnvInput | null>>;

interface Context {
  readonly env: Readonly<Record<string, EnvValue>>;
  readonly onSave: (changes: EnvChanges) => void;
  /** The one whose value is given anew. */
  readonly editing: string | undefined;
  readonly edit: (name: string | undefined) => void;
}

const EnvContext = createContext<Context | null>(null);

const useEnv = (): Context => {
  const context = use(EnvContext);
  if (context === null) {
    throw new Error("EnvEditor components must be used within EnvEditor.Root.");
  }
  return context;
};

function Root({
  env,
  onSave,
  className,
  ...props
}: ComponentProps<"div"> & Pick<Context, "env" | "onSave">) {
  const [editing, edit] = useState<string>();
  const context = useMemo(() => ({ env, onSave, editing, edit }), [env, onSave, editing]);
  return (
    <EnvContext value={context}>
      <div
        data-slot="env-editor"
        className={cn("flex min-w-0 flex-col gap-2 text-[13px]", className)}
        {...props}
      />
    </EnvContext>
  );
}

/** The variables there are; pressing a value gives it anew. */
function List({ className, ...props }: Omit<ComponentProps<"ul">, "children">) {
  const { env, onSave, editing, edit } = useEnv();
  const names = Object.keys(env);
  return names.length === 0 ? null : (
    <ul
      data-slot="env-editor-list"
      className={cn("flex min-w-0 flex-col divide-y divide-border", className)}
      {...props}
    >
      {names.map((name) => {
        const kept = env[name];
        if (kept === undefined) {
          return null;
        }
        return editing === name ? (
          <li key={name} className="py-1.5">
            <Form name={name} />
          </li>
        ) : (
          <li key={name} className="flex h-9 min-w-0 items-center gap-3">
            <code className="shrink-0 font-mono text-xs">{name}</code>
            <button
              type="button"
              onClick={() => edit(name)}
              aria-label={`Change ${name}`}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
            >
              {"secret" in kept ? (
                <>
                  <LockIcon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">
                    {kept.secret.startsWith("env:")
                      ? `From ${kept.secret.slice(4)}`
                      : "Kept secret"}
                  </span>
                </>
              ) : (
                <span className="truncate font-mono">{kept.value}</span>
              )}
            </button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={`Remove ${name}`}
              onClick={() => onSave({ [name]: null })}
            >
              <XIcon aria-hidden />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** One variable to give: a new one, or, with `name`, one there is. */
function Form({
  name: fixed,
  className,
  ...props
}: Omit<ComponentProps<"form">, "children" | "onSubmit"> & { name?: string | undefined }) {
  const { env, onSave, edit } = useEnv();
  const id = useId();
  const was = fixed === undefined ? undefined : env[fixed];
  const [typed, setTyped] = useState("");
  const [value, setValue] = useState(was !== undefined && "value" in was ? was.value : "");
  const [chosen, setChosen] = useState(was === undefined ? undefined : "secret" in was);
  const name = fixed ?? typed.trim();
  // As its name suggests, until the person says.
  const secret = chosen ?? SECRET.test(name);
  const wrong = name !== "" && !NAME.test(name);
  const ready = name !== "" && !wrong && value !== "";
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!ready) {
      return;
    }
    onSave({ [name]: secret ? { secretValue: value } : value });
    setTyped("");
    setValue("");
    setChosen(undefined);
    edit(undefined);
  };
  return (
    <form
      data-slot="env-editor-form"
      autoComplete="off"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && fixed !== undefined) {
          event.stopPropagation();
          edit(undefined);
        }
      }}
      className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}
      {...props}
    >
      {fixed === undefined ? (
        <Input
          aria-label="Name"
          placeholder="NAME"
          value={typed}
          aria-invalid={wrong}
          onChange={(event) => setTyped(event.target.value)}
          spellCheck={false}
          autoCapitalize="characters"
          className="w-40 font-mono text-xs md:text-xs"
        />
      ) : (
        <code className="font-mono text-xs">{fixed}</code>
      )}
      <Input
        aria-label={fixed === undefined ? "Value" : `Value of ${fixed}`}
        placeholder="Value"
        type={secret ? "password" : "text"}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        autoFocus={fixed !== undefined}
        autoComplete="off"
        data-1p-ignore
        data-lpignore="true"
        spellCheck={false}
        className="min-w-32 flex-1 font-mono text-xs md:text-xs"
      />
      <label htmlFor={`${id}-secret`} className="flex items-center gap-1.5 text-xs">
        <input
          id={`${id}-secret`}
          type="checkbox"
          checked={secret}
          onChange={(event) => setChosen(event.target.checked)}
          className="size-3.5 accent-foreground"
        />
        Secret
      </label>
      <Button type="submit" variant="outline" disabled={!ready}>
        {fixed === undefined ? (
          <>
            <PlusIcon aria-hidden />
            Add
          </>
        ) : (
          "Save"
        )}
      </Button>
      {wrong ? (
        <p role="alert" className="basis-full text-xs text-destructive">
          A name has letters, digits and underscores, and does not start with a digit.
        </p>
      ) : null}
    </form>
  );
}

/** The variables there are, and a line to add one. */
function Editor(props: Omit<ComponentProps<typeof Root>, "children">) {
  return (
    <Root {...props}>
      <List />
      <Form />
    </Root>
  );
}

Editor.displayName = "EnvEditor";
Root.displayName = "EnvEditor.Root";
List.displayName = "EnvEditor.List";
Form.displayName = "EnvEditor.Form";

export const EnvEditor = Object.assign(Editor, { Root, List, Form });
