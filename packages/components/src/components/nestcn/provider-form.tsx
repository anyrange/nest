"use client";

// How a provider runs: its name, the program, the arguments and the home it runs with, as far as
// its kind takes them. Of a provider there is, what changed; of a new one, all of it.
import { createContext, use, useId, useMemo, useState } from "react";
import type { ComponentProps, SyntheticEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ProviderField } from "@/lib/providers-page";
import { joinArgs, splitArgs } from "@/lib/shell-args";
import { cn } from "@/lib/utils";

/** The settings a line of text gives. */
type Line = "label" | "command" | "args" | "home";

const LINES: Record<Line, { readonly label: string; readonly hint: string }> = {
  label: { label: "Name", hint: "What it is called here" },
  command: { label: "Command", hint: "The one on this machine’s PATH" },
  args: { label: "Arguments", hint: "None" },
  home: { label: "Home", hint: "Its own default, such as ~/.claude" },
};

export interface ProviderFormValue {
  readonly label?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly home?: string | undefined;
}

/** What to change: `null` for a setting that was emptied. */
export interface ProviderFormChanges {
  readonly label?: string | null;
  readonly command?: string | null;
  readonly args?: ReadonlyArray<string> | null;
  readonly home?: string | null;
}

type Texts = Readonly<Record<Line, string>>;

const textsOf = ({ label = "", command = "", args = [], home = "" }: ProviderFormValue): Texts => ({
  label,
  command,
  args: joinArgs(args),
  home,
});

interface Context {
  readonly id: string;
  readonly texts: Texts;
  readonly lines: ReadonlyArray<Line>;
  readonly required: ReadonlyArray<ProviderField>;
  readonly hints: Partial<Record<Line, string>>;
  readonly type: (line: Line, text: string) => void;
  readonly changed: boolean;
  readonly complete: boolean;
  readonly reset: () => void;
}

const FormContext = createContext<Context | null>(null);

const useForm = (): Context => {
  const context = use(FormContext);
  if (context === null) {
    throw new Error("ProviderForm components must be used within ProviderForm.Root.");
  }
  return context;
};

const EMPTY: ProviderFormValue = {};
const NONE: ReadonlyArray<ProviderField> = [];
const NO_HINTS: Partial<Record<Line, string>> = {};

function Root({
  fields,
  required = NONE,
  value = EMPTY,
  hints = NO_HINTS,
  onSave,
  className,
  ...props
}: Omit<ComponentProps<"form">, "onSubmit"> & {
  /** The settings it takes, beside its name. */
  fields: ReadonlyArray<ProviderField>;
  /** Those it does not run without. */
  required?: ReadonlyArray<ProviderField> | undefined;
  /** As it is now. */
  value?: ProviderFormValue | undefined;
  /** What an empty line stands for, in place of the usual. */
  hints?: Partial<Record<Line, string>> | undefined;
  /** Given what changed alone. */
  onSave: (changes: ProviderFormChanges) => void;
}) {
  const id = useId();
  // What was typed over what is there: a line nobody touched follows `value`.
  const [typed, setTyped] = useState<Partial<Record<Line, string>>>({});
  const context = useMemo(() => {
    const kept = textsOf(value);
    const texts = { ...kept, ...typed };
    const lines: ReadonlyArray<Line> = [
      "label",
      ...(["command", "args", "home"] as const).filter((line) => fields.includes(line)),
    ];
    return {
      id,
      texts,
      lines,
      required,
      hints,
      type: (line: Line, text: string) => setTyped((was) => ({ ...was, [line]: text })),
      changed: lines.some((line) => texts[line].trim() !== kept[line]),
      complete: required.every((field) => field === "env" || texts[field].trim() !== ""),
      reset: () => setTyped({}),
    };
  }, [id, fields, required, value, hints, typed]);
  const { texts, lines, complete } = context;
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!complete) {
      return;
    }
    const kept = textsOf(value);
    const changes = Object.fromEntries(
      lines
        .map((line) => [line, texts[line].trim()] as const)
        .filter(([line, text]) => text !== kept[line])
        .map(([line, text]) => [
          line,
          text === "" ? null : line === "args" ? splitArgs(text) : text,
        ]),
    );
    onSave(changes);
    setTyped({});
  };
  return (
    <FormContext value={context}>
      <form
        data-slot="provider-form"
        autoComplete="off"
        onSubmit={submit}
        className={cn("flex min-w-0 flex-col gap-3 text-[13px]", className)}
        {...props}
      />
    </FormContext>
  );
}

function Fields({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { id, texts, lines, required, hints, type } = useForm();
  return (
    <div
      data-slot="provider-form-fields"
      className={cn("grid min-w-0 gap-3 sm:grid-cols-2", className)}
      {...props}
    >
      {lines.map((line) => (
        <div key={line} className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={`${id}-${line}`}>{LINES[line].label}</label>
          <Input
            id={`${id}-${line}`}
            value={texts[line]}
            required={line !== "label" && required.includes(line)}
            placeholder={hints[line] ?? LINES[line].hint}
            spellCheck={false}
            onChange={(event) => type(line, event.target.value)}
            className={cn(
              "text-[13px] md:text-[13px]",
              line !== "label" && "font-mono text-xs placeholder:font-sans md:text-xs",
            )}
          />
        </div>
      ))}
    </div>
  );
}

/** Save and undo, while something changed. */
function Actions({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { changed, complete, reset } = useForm();
  return changed ? (
    <div
      data-slot="provider-form-actions"
      className={cn("flex items-center gap-2", className)}
      {...props}
    >
      <Button type="submit" size="sm" disabled={!complete}>
        Save
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={reset}>
        Undo
      </Button>
    </div>
  ) : null;
}

function Form(props: Omit<ComponentProps<typeof Root>, "children">) {
  return (
    <Root {...props}>
      <Fields />
      <Actions />
    </Root>
  );
}

Form.displayName = "ProviderForm";
Root.displayName = "ProviderForm.Root";
Fields.displayName = "ProviderForm.Fields";
Actions.displayName = "ProviderForm.Actions";

export const ProviderForm = Object.assign(Form, { Root, Fields, Actions });
