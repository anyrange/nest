"use client";

// Another provider, in three steps: what it is, what it is called, and how it runs. Two of a kind
// are two accounts, told apart by a name, an id and a color. A kind that needs its command, and
// the agents of a registry (`onBrowse`), are under "Show more".
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, ReactNode, SyntheticEvent } from "react";

import { AccentColor } from "@/components/nestcn/accent-color";
import { ProviderForm, SettingInput, SettingRow } from "@/components/nestcn/provider-form";
import type { ProviderFormChanges } from "@/components/nestcn/provider-form";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { WorkingDots } from "@/components/nestcn/working";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formOf, idProblem, providerId } from "@/lib/providers-page";
import type { HostSetting, ListedAgent, ProviderChanges, ProviderKind } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

export interface NewProvider {
  /** Free, and what models are named by: `claude_work`. */
  readonly id: string;
  readonly settings: ProviderChanges & { readonly kind: string };
}

const STEPS = ["Provider", "Identity", "Config"] as const;

/** Where going to a step gets: there, or to the first one before it that is not right yet. */
export const stepTo = (to: number, problems: ReadonlyArray<string | undefined>): number => {
  const wrong = problems.findIndex((problem) => problem !== undefined);
  return wrong === -1 ? to : Math.min(wrong, to);
};

/** The steps there are, with a check on those that are done. Any of them can be gone to. */
function Stepper({
  step,
  disabled,
  onStep,
}: {
  readonly step: number;
  /** Whether there is only the first one, as for an agent that is added as it is. */
  readonly disabled: boolean;
  readonly onStep: (step: number) => void;
}) {
  return (
    <ol
      data-slot="add-provider-steps"
      className="grid grid-cols-3 gap-1 rounded-xl bg-muted/60 p-1 text-[13px]"
    >
      {STEPS.map((name, index) => {
        const current = index === step;
        const done = index < step;
        return (
          <li key={name} className="min-w-0">
            <button
              type="button"
              aria-current={current ? "step" : undefined}
              disabled={disabled && !current}
              onClick={() => onStep(index)}
              className="flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-[current=step]:bg-background aria-[current=step]:text-foreground aria-[current=step]:shadow-xs dark:aria-[current=step]:bg-input/50"
            >
              <span
                aria-hidden
                className={cn(
                  "grid size-5 shrink-0 place-items-center rounded-full text-xs tabular-nums",
                  done
                    ? "bg-primary text-primary-foreground"
                    : "ring-1 ring-foreground/15 ring-inset",
                )}
              >
                {done ? <CheckIcon className="size-3" /> : index + 1}
              </span>
              <span className="truncate">{name}</span>
              {done ? <span className="sr-only">, done</span> : null}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** One of those to choose from: a radio button that looks like a card. */
function Choice({
  icon,
  children,
  note,
  className,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { icon: ReactNode; note?: ReactNode }) {
  return (
    <label
      className={cn(
        "relative flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm outline-ring hover:bg-muted has-checked:bg-primary/8 has-checked:ring-2 has-checked:ring-primary has-checked:ring-inset has-disabled:pointer-events-none has-disabled:opacity-50 has-focus-visible:outline-2 has-focus-visible:outline-offset-1",
        className,
      )}
    >
      <input type="radio" className="peer sr-only" {...props} />
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">{children}</span>
      {note === undefined ? null : (
        <span className="shrink-0 text-xs text-muted-foreground">{note}</span>
      )}
      <span
        aria-hidden
        className="hidden size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground peer-checked:grid"
      >
        <CheckIcon className="size-3" />
      </span>
    </label>
  );
}

/** The agents of a registry, with a search. It is read when it is first shown. */
function Registry({
  name,
  picked,
  onBrowse,
  onPick,
}: {
  /** The name of the radio buttons it is among. */
  readonly name: string;
  readonly picked: string | undefined;
  readonly onBrowse: () => Promise<ReadonlyArray<ListedAgent>>;
  readonly onPick: (agent: ListedAgent) => void;
}) {
  const [agents, setAgents] = useState<ReadonlyArray<ListedAgent>>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const all = await onBrowse();
        if (current) {
          setAgents(all);
          setFailure(undefined);
        }
      } catch (error) {
        if (current) {
          setFailure(error instanceof Error ? error.message : "The agents could not be read.");
        }
      }
    })();
    return () => {
      current = false;
    };
  }, [onBrowse]);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = agents?.filter(({ id, name: called, description = "" }) => {
    const text = `${id} ${called} ${description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return (
    <div data-slot="add-provider-registry" className="flex min-w-0 flex-col gap-2">
      <Input
        type="search"
        aria-label="Search the ACP registry"
        placeholder={
          agents === undefined
            ? "Search the ACP registry"
            : `Search ${agents.length} agents of the ACP registry`
        }
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          // It searches as it is typed: Enter would go on with what is picked behind it.
          if (event.key === "Enter") {
            event.preventDefault();
          }
        }}
      />
      {failure === undefined ? null : (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {agents === undefined && failure === undefined ? (
        <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
          <WorkingDots />
          Reading the agents there are
        </p>
      ) : null}
      {found === undefined ? null : (
        <ul className="-mx-1 flex max-h-60 min-w-0 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1">
          {found.map((agent) => (
            <li key={agent.id}>
              <Choice
                name={name}
                checked={agent.id === picked}
                disabled={agent.by === undefined}
                onChange={() => onPick(agent)}
                icon={<ProviderIcon of={agent.id} src={agent.icon} />}
                note={agent.by === undefined ? "Not for this machine" : agent.version}
              >
                <span className="truncate">{agent.name}</span>
                {agent.description === undefined ? null : (
                  <span className="truncate text-xs text-muted-foreground">
                    {agent.description}
                  </span>
                )}
              </Choice>
            </li>
          ))}
          {found.length === 0 ? (
            <li className="px-2 py-1.5 text-sm text-muted-foreground">
              No agent is called “{query.trim()}”.
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

interface AddProviderProps {
  kinds: ReadonlyArray<ProviderKind>;
  /** The ids there are. */
  taken: ReadonlyArray<string>;
  /** The kinds there is one of already: another of them needs an account of its own. */
  used?: ReadonlyArray<string> | undefined;
  /** What the host keeps beside a kind's fields: with "color", it can be given one. */
  takes?: ReadonlyArray<HostSetting> | undefined;
  /** Adds it. Where it rejects, the dialog stays and says why. */
  onAdd: (provider: NewProvider) => void | Promise<void>;
  /**
   * Reads the agents of a registry, to add one of them as it is: `onPick` is given it. Keep it the
   * same function: another is another registry, which is read anew.
   */
  onBrowse?: (() => Promise<ReadonlyArray<ListedAgent>>) | undefined;
  onPick?: ((agent: ListedAgent) => void) | undefined;
}

const NONE: ReadonlyArray<never> = [];

/** What was typed of its name and its id: none, and they follow what was picked. */
interface Identity {
  readonly label?: string | undefined;
  readonly id?: string | undefined;
  readonly color?: string | undefined;
}

function Wizard({
  kinds,
  taken,
  used = NONE,
  takes = NONE,
  onAdd,
  onBrowse,
  onPick,
  adding,
  setAdding,
  onDone,
}: AddProviderProps & {
  adding: boolean;
  setAdding: (adding: boolean) => void;
  onDone: () => void;
}) {
  const uid = useId();
  const plain = kinds.filter(({ required }) => required.length === 0);
  const featured = plain.length === 0 ? kinds : plain;
  const others = kinds.filter((each) => !featured.includes(each));
  const browses = onBrowse !== undefined && onPick !== undefined;
  const [kind, setKind] = useState(featured[0]);
  const [agent, setAgent] = useState<ListedAgent>();
  const [more, setMore] = useState(false);
  const [identity, setIdentity] = useState<Identity>({});
  const [step, setStep] = useState(0);
  const [failure, setFailure] = useState<string>();
  const panel = useRef<HTMLDivElement>(null);
  const shown = useRef(step);
  useEffect(() => {
    // A new step is read out, and Tab goes to the first thing in it.
    if (shown.current !== step) {
      shown.current = step;
      panel.current?.focus();
    }
  }, [step]);

  const label = identity.label ?? kind?.label ?? "";
  const id = identity.id ?? (kind === undefined ? "" : providerId(kind, label, taken));
  const problem = idProblem(id, taken);
  const go = (to: number) => setStep(stepTo(to, [undefined, problem]));
  const pick = (next: ProviderKind | undefined) => {
    setAgent(undefined);
    if (next?.id !== kind?.id) {
      setKind(next);
      setIdentity({});
      setFailure(undefined);
    }
  };
  const next = (event: SyntheticEvent) => {
    event.preventDefault();
    if (agent === undefined) {
      go(step + 1);
    } else {
      onPick?.(agent);
      onDone();
    }
  };
  const add = async (changes: ProviderFormChanges) => {
    if (kind === undefined || problem !== undefined) {
      go(1);
      throw new Error(problem);
    }
    setAdding(true);
    setFailure(undefined);
    try {
      await onAdd({
        id,
        settings: {
          ...changes,
          kind: kind.id,
          label: label.trim() || kind.label,
          ...(identity.color === undefined ? {} : { color: identity.color }),
        },
      });
      onDone();
    } catch (error) {
      setFailure(
        error instanceof Error && error.message !== ""
          ? error.message
          : "It was not added. Try again.",
      );
      throw error;
    } finally {
      setAdding(false);
    }
  };
  const cards = (of: ReadonlyArray<ProviderKind>, name: string) => (
    <div role="radiogroup" aria-label={name} className="grid min-w-0 gap-2 sm:grid-cols-2">
      {of.map((each, index) => (
        <Choice
          key={each.id}
          name={`${uid}-kind`}
          checked={agent === undefined && each.id === kind?.id}
          autoFocus={index === 0 && of === featured}
          onChange={() => pick(each)}
          icon={<ProviderIcon of={each.id} />}
          className="bg-muted/50 ring-1 ring-foreground/5 ring-inset"
        >
          <span className="truncate font-medium">{each.label}</span>
        </Choice>
      ))}
    </div>
  );
  const form = `${uid}-${step}`;
  const last = step === STEPS.length - 1 || agent !== undefined;
  const hasOwnHome = kind?.fields.some((field) => field === "home" || field === "accountHome");
  return (
    <>
      <DialogHeader className="gap-1.5 px-5 pt-5">
        <DialogTitle>Add provider</DialogTitle>
        <DialogDescription className="text-[13px]">
          Another account of one you have, or another agent.
        </DialogDescription>
        <div className="pt-2.5 pb-4">
          <Stepper step={step} disabled={agent !== undefined || adding} onStep={go} />
        </div>
      </DialogHeader>
      <div
        ref={panel}
        role="group"
        aria-label={STEPS[step]}
        tabIndex={-1}
        className="min-h-0 min-w-0 overflow-y-auto overscroll-contain border-y border-border px-5 py-3 outline-none"
      >
        {step === 0 ? (
          <form id={form} onSubmit={next} className="flex min-w-0 flex-col gap-3 py-1">
            {cards(featured, "Provider")}
            {others.length === 0 && !browses ? null : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={more}
                aria-controls={`${uid}-more`}
                className="-ml-1 self-start text-muted-foreground"
                onClick={() => {
                  setMore(!more);
                  if (
                    more &&
                    (agent !== undefined || !featured.some((each) => each.id === kind?.id))
                  ) {
                    pick(featured[0]);
                  }
                }}
              >
                {more ? "Show less" : "Show more"}
                <ChevronDownIcon aria-hidden className={cn(more && "rotate-180")} />
              </Button>
            )}
            {more ? (
              <div id={`${uid}-more`} className="flex min-w-0 flex-col gap-4">
                {others.length === 0 ? null : cards(others, "Your own")}
                {browses ? (
                  <Registry
                    name={`${uid}-kind`}
                    picked={agent?.id}
                    onBrowse={onBrowse}
                    onPick={setAgent}
                  />
                ) : null}
              </div>
            ) : null}
          </form>
        ) : null}
        {step === 1 ? (
          <form id={form} onSubmit={next} autoComplete="off">
            <SettingRow
              title="Label"
              description="Shown in the provider list."
              htmlFor={`${uid}-label`}
              control={
                <SettingInput
                  id={`${uid}-label`}
                  aria-describedby={`${uid}-label-about`}
                  placeholder={kind?.label}
                  value={label}
                  onChange={(event) => setIdentity({ ...identity, label: event.target.value })}
                />
              }
            />
            <SettingRow
              title="ID"
              description="What its models are named by. Letters, digits, - and _."
              htmlFor={`${uid}-id`}
              control={
                <SettingInput
                  id={`${uid}-id`}
                  aria-describedby={`${uid}-id-about ${uid}-id-problem`}
                  aria-invalid={problem !== undefined}
                  autoCapitalize="none"
                  value={id}
                  onChange={(event) => setIdentity({ ...identity, id: event.target.value })}
                />
              }
            >
              <p
                id={`${uid}-id-problem`}
                role="alert"
                className="-mt-1.5 text-xs text-destructive empty:hidden"
              >
                {problem}
              </p>
            </SettingRow>
            {takes.includes("color") ? (
              <SettingRow
                title="Accent color"
                description="Optional. Marks its icon in lists and pickers."
                className="[&>div]:flex-row [&>div]:items-center"
                control={
                  <AccentColor
                    value={identity.color}
                    onValueChange={(color) => setIdentity({ ...identity, color })}
                  />
                }
              />
            ) : null}
          </form>
        ) : null}
        {kind === undefined ? null : (
          // It stays while another step is shown, with what was typed into it.
          <div className={cn(step !== 2 && "hidden")}>
            <ProviderForm.Root
              key={kind.id}
              id={`${uid}-2`}
              named={false}
              fields={kind.fields}
              required={kind.required}
              words={kind.form}
              onSave={add}
            >
              {hasOwnHome === true && used.includes(kind.id) ? (
                <p className="pt-2 text-xs text-muted-foreground">
                  With a home of its own it has its own account. Without one it shares that of the{" "}
                  {kind.label} you have.
                </p>
              ) : null}
              <ProviderForm.Fields />
              {formOf(kind.fields, kind.form).every(({ field }) => field === "env") ? (
                <p className="py-3 text-muted-foreground">It has nothing to set here.</p>
              ) : null}
            </ProviderForm.Root>
          </div>
        )}
      </div>
      <footer className="flex min-w-0 flex-wrap items-center justify-end gap-2 px-5 py-3.5">
        <p role="alert" className="min-w-0 flex-1 text-[13px] text-destructive empty:hidden">
          {failure}
        </p>
        {step === 0 ? (
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={adding}
            onClick={() => setStep(step - 1)}
          >
            Back
          </Button>
        )}
        <Button type="submit" form={form} disabled={adding}>
          {adding ? "Adding" : last ? "Add" : "Next"}
        </Button>
      </footer>
    </>
  );
}

export function AddProvider({
  kinds,
  taken,
  used,
  takes,
  onAdd,
  onBrowse,
  onPick,
  children,
  ...props
}: Omit<ComponentProps<typeof Dialog>, "open" | "onOpenChange"> &
  AddProviderProps & {
    /** The button that opens it. */
    children: ReactNode;
  }) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // While one is added it stays: it is where a failure is told.
  const change = (next: boolean) => {
    if (!adding) {
      setOpen(next);
    }
  };
  return (
    <Dialog open={open} onOpenChange={change} {...props}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <Wizard
          kinds={kinds}
          taken={taken}
          used={used}
          takes={takes}
          onAdd={onAdd}
          onBrowse={onBrowse}
          onPick={onPick}
          adding={adding}
          setAdding={setAdding}
          onDone={() => setOpen(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
