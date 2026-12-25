"use client";

// How a provider runs: its name, the program, the arguments and the home it runs with, as far as
// its kind takes them, and in its kind's words. Of a provider there is, what changed; of a new
// one, all of it. Its rows are there apart, for other settings beside these.
import { ChevronDownIcon } from "lucide-react";
import { createContext, use, useId, useMemo, useState } from "react";
import type { ComponentProps, ReactNode, SyntheticEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formOf } from "@/lib/providers-page";
import type { ProviderField, ProviderFormField } from "@/lib/providers-page";
import { joinArgs, splitArgs } from "@/lib/shell-args";
import { cn } from "@/lib/utils";

/** The settings a line of text gives. */
type Line = "label" | Exclude<ProviderField, "env">;

export interface ProviderFormValue {
  readonly label?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly home?: string | undefined;
  readonly accountHome?: string | undefined;
  readonly signInMethod?: string | undefined;
}

/** What to change: `null` for a setting that was emptied. */
export type ProviderFormChanges = {
  readonly [Setting in keyof ProviderFormValue]: Exclude<
    ProviderFormValue[Setting],
    undefined
  > | null;
};

/** One setting: what it is, and what sets it at its right, or under it where there is no room. */
export function SettingRow({
  title,
  description,
  htmlFor,
  control,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  title: ReactNode;
  /** What the title does not say. Its id is `htmlFor` with `-about` after it. */
  description?: ReactNode;
  /** The id of what sets it, which the title is then the label of. */
  htmlFor?: string | undefined;
  control?: ReactNode;
}) {
  return (
    <div
      data-slot="setting-row"
      className={cn("@container/setting flex min-w-0 flex-col gap-3 py-3 text-[13px]", className)}
      {...props}
    >
      <div className="flex min-w-0 flex-col gap-x-8 gap-y-2 @md/setting:flex-row @md/setting:items-center @md/setting:justify-between">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {htmlFor === undefined ? (
            <span className="font-medium">{title}</span>
          ) : (
            <label htmlFor={htmlFor} className="font-medium">
              {title}
            </label>
          )}
          {description === undefined ? null : (
            <p
              id={htmlFor === undefined ? undefined : `${htmlFor}-about`}
              className="text-xs text-pretty text-muted-foreground"
            >
              {description}
            </p>
          )}
        </div>
        {control}
      </div>
      {children}
    </div>
  );
}

/** A line of text at the right of a `SettingRow`. */
export function SettingInput({ className, ...props }: ComponentProps<typeof Input>) {
  return (
    <Input
      autoComplete="off"
      spellCheck={false}
      className={cn("w-full text-[13px] @md/setting:w-56 md:text-[13px]", className)}
      {...props}
    />
  );
}

/** One of a few, at the right of a `SettingRow`. Empty, it is the provider's own default. */
export function SettingSelect({
  options,
  placeholder = "Default",
  className,
  ...props
}: Omit<ComponentProps<"select">, "children"> & {
  options: NonNullable<ProviderFormField["options"]>;
  placeholder?: string | undefined;
}) {
  return (
    <span className="relative w-full shrink-0 @md/setting:w-56">
      <select
        className={cn(
          "h-8 w-full appearance-none truncate rounded-lg border border-input bg-transparent pr-8 pl-2.5 text-[13px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 [&>option]:bg-popover [&>option]:text-popover-foreground",
          className,
        )}
        {...props}
      >
        <option value="">{placeholder}</option>
        {options.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute top-2 right-2.5 size-4 text-muted-foreground"
      />
    </span>
  );
}

type Texts = Readonly<Record<Line, string>>;

const textsOf = ({
  label = "",
  command = "",
  args = [],
  home = "",
  accountHome = "",
  signInMethod = "",
}: ProviderFormValue): Texts => ({
  label,
  command,
  args: joinArgs(args),
  home,
  accountHome,
  signInMethod,
});

/** A line there is to fill in, in words. */
interface FormLine extends Omit<ProviderFormField, "field"> {
  readonly line: Line;
}

interface Context {
  readonly id: string;
  readonly texts: Texts;
  readonly lines: ReadonlyArray<FormLine>;
  readonly required: ReadonlyArray<ProviderField>;
  readonly type: (line: Line, text: string) => void;
  readonly changed: boolean;
  readonly complete: boolean;
  readonly saving: boolean;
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

function Root({
  fields,
  required = NONE,
  words,
  named = true,
  value = EMPTY,
  onSave,
  className,
  ...props
}: Omit<ComponentProps<"form">, "onSubmit"> & {
  /** The settings it takes, beside its name. */
  fields: ReadonlyArray<ProviderField>;
  /** Those it does not run without. */
  required?: ReadonlyArray<ProviderField> | undefined;
  /** Its fields in its kind's own words: `form` of its `ProviderKind`. */
  words?: ReadonlyArray<ProviderFormField> | undefined;
  /** Whether its name is one of them. */
  named?: boolean | undefined;
  /** As it is now. */
  value?: ProviderFormValue | undefined;
  /** Given what changed alone. Where it rejects, what was typed stays. */
  onSave: (changes: ProviderFormChanges) => void | Promise<void>;
}) {
  const id = useId();
  // What was typed over what is there: a line nobody touched follows `value`.
  const [typed, setTyped] = useState<Partial<Record<Line, string>>>({});
  const [saving, setSaving] = useState(false);
  const context = useMemo(() => {
    const kept = textsOf(value);
    const texts = { ...kept, ...typed };
    const lines: ReadonlyArray<FormLine> = [
      ...(named
        ? [{ line: "label" as const, label: "Name", placeholder: "What it is called here" }]
        : []),
      ...formOf(fields, words).flatMap(({ field, ...rest }) =>
        field === "env" ? [] : [{ line: field, ...rest }],
      ),
    ];
    return {
      id,
      texts,
      lines,
      required,
      type: (line: Line, text: string) => setTyped((was) => ({ ...was, [line]: text })),
      changed: lines.some(({ line }) => texts[line].trim() !== kept[line]),
      complete: required.every((field) => field === "env" || texts[field].trim() !== ""),
      saving,
      reset: () => setTyped({}),
    };
  }, [id, fields, required, words, named, value, typed, saving]);
  const { texts, lines, complete } = context;
  const save = async () => {
    const kept = textsOf(value);
    const changes = Object.fromEntries(
      lines
        .map(({ line }) => [line, texts[line].trim()] as const)
        .filter(([line, text]) => text !== kept[line])
        .map(([line, text]) => [
          line,
          text === "" ? null : line === "args" ? splitArgs(text) : text,
        ]),
    );
    setSaving(true);
    try {
      await onSave(changes);
      // What was typed meanwhile is not saved yet.
      setTyped((was) =>
        Object.fromEntries(
          lines.flatMap(({ line }) => {
            const text = was[line];
            return text === undefined || text === typed[line] ? [] : [[line, text]];
          }),
        ),
      );
    } catch {
      // Whoever was to save it says why it was not.
    } finally {
      setSaving(false);
    }
  };
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (complete && !saving) {
      void save();
    }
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
  const { id, texts, lines, required, type } = useForm();
  return (
    <div
      data-slot="provider-form-fields"
      className={cn("flex min-w-0 flex-col", className)}
      {...props}
    >
      {lines.map(({ line, label, description, placeholder, options }) => {
        const needed = line !== "label" && required.includes(line);
        const shared = {
          id: `${id}-${line}`,
          value: texts[line],
          required: needed,
          "aria-describedby": description === undefined ? undefined : `${id}-${line}-about`,
          placeholder,
        };
        return (
          <SettingRow
            key={line}
            title={label}
            description={description}
            htmlFor={shared.id}
            control={
              options === undefined ? (
                <SettingInput
                  {...shared}
                  // More than spaces.
                  pattern={needed ? String.raw`.*\S.*` : undefined}
                  onChange={(event) => type(line, event.target.value)}
                />
              ) : (
                <SettingSelect
                  {...shared}
                  options={options}
                  onChange={(event) => type(line, event.target.value)}
                />
              )
            }
          />
        );
      })}
    </div>
  );
}

/** Save and undo, while something changed. */
function Actions({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { changed, complete, saving, reset } = useForm();
  return changed ? (
    <div
      data-slot="provider-form-actions"
      className={cn("flex items-center gap-2", className)}
      {...props}
    >
      <Button type="submit" size="sm" disabled={!complete || saving}>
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
