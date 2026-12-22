"use client";

// Models that each keep their own settings: pick one from the list, or open it to set its effort,
// its context and what else it takes. Auto leaves the choice to the harness.
import { CheckIcon, ChevronLeftIcon, SlidersHorizontalIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ComponentProps } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { ModelTrigger } from "@/components/nestcn/model-picker";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type ModelSetting =
  | {
      readonly kind: "choice";
      readonly id: string;
      readonly label: string;
      readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
    }
  | {
      readonly kind: "switch";
      readonly id: string;
      readonly label: string;
      readonly note?: string | undefined;
    };

export interface ConfigurableModel {
  readonly id: string;
  readonly name: string;
  readonly settings?: ReadonlyArray<ModelSetting> | undefined;
}

/** A model's settings by their ids: a choice's id, or whether a switch is on. */
export type ModelSettings = Readonly<Record<string, string | boolean>>;

/** What a model is set to, in a line: "High, 1M, Fast". */
const summarize = (model: ConfigurableModel, settings: ModelSettings | undefined) =>
  (model.settings ?? [])
    .flatMap((setting) => {
      const value = settings?.[setting.id];
      const label =
        setting.kind === "switch"
          ? value === true
            ? setting.label
            : undefined
          : setting.choices.find(({ id }) => id === value)?.label;
      return label === undefined ? [] : [label];
    })
    .join(", ");

function Switch({
  label,
  note,
  checked,
  onCheckedChange,
}: {
  readonly label: string;
  readonly note?: string | undefined;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className="group/switch flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {label}
        {note === undefined ? null : <span className="text-xs text-muted-foreground">{note}</span>}
      </span>
      <span
        aria-hidden
        className="flex h-4.5 w-8 shrink-0 rounded-full bg-foreground/15 p-0.5 transition-colors group-aria-checked/switch:bg-primary motion-reduce:transition-none"
      >
        <span className="size-3.5 rounded-full bg-background shadow-sm transition-transform group-aria-checked/switch:translate-x-3.5 motion-reduce:transition-none" />
      </span>
    </button>
  );
}

function Settings({
  model,
  settings,
  onChange,
  onBack,
}: {
  readonly model: ConfigurableModel;
  readonly settings: ModelSettings | undefined;
  readonly onChange: (settings: ModelSettings) => void;
  readonly onBack: () => void;
}) {
  const name = useId();
  return (
    <div className="p-1.5">
      <button
        type="button"
        autoFocus
        aria-label="Back to models"
        onClick={onBack}
        className="mb-1 flex h-8 w-full items-center gap-2 rounded-lg px-1.5 text-[13px] font-medium outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <ChevronLeftIcon aria-hidden className="size-4 text-muted-foreground" />
        <ProviderIcon of={model.id} className="size-3.5" />
        <ModelName>{model.name}</ModelName>
      </button>
      {model.settings?.map((setting) =>
        setting.kind === "switch" ? (
          <Switch
            key={setting.id}
            label={setting.label}
            note={setting.note}
            checked={settings?.[setting.id] === true}
            onCheckedChange={(on) => onChange({ ...settings, [setting.id]: on })}
          />
        ) : (
          <fieldset key={setting.id} className="px-2.5 py-2">
            <legend className="float-left mb-1.5 text-[13px]">{setting.label}</legend>
            <div className="clear-both flex rounded-lg bg-foreground/6 p-0.5">
              {setting.choices.map((choice) => (
                <label
                  key={choice.id}
                  className="flex h-6.5 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground has-checked:bg-background has-checked:text-foreground has-checked:shadow-sm has-focus-visible:ring-2 has-focus-visible:ring-ring/70"
                >
                  <input
                    type="radio"
                    name={`${name}-${setting.id}`}
                    checked={settings?.[setting.id] === choice.id}
                    onChange={() => onChange({ ...settings, [setting.id]: choice.id })}
                    className="sr-only"
                  />
                  <span className="truncate">{choice.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
        ),
      )}
    </div>
  );
}

export function ModelOptions({
  models,
  value,
  onValueChange,
  settings,
  onSettingsChange,
  auto,
  onAutoChange,
  align = "start",
  ...props
}: Omit<ComponentProps<typeof ModelTrigger>, "value" | "children" | "model" | "name"> & {
  models: ReadonlyArray<ConfigurableModel>;
  value: string;
  onValueChange: (id: string) => void;
  /** Each model's settings, by its id. */
  settings: Readonly<Record<string, ModelSettings>>;
  onSettingsChange: (model: string, settings: ModelSettings) => void;
  /** Whether the model is picked for each task. Without it, Auto is not offered. */
  auto?: boolean | undefined;
  onAutoChange?: ((auto: boolean) => void) | undefined;
  align?: "start" | "center" | "end" | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string>();
  const current = models.find(({ id }) => id === value);
  const edited = models.find(({ id }) => id === editing);
  const set = current === undefined ? "" : summarize(current, settings[current.id]);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setEditing(undefined);
      }}
    >
      <ModelTrigger
        model={auto === true ? undefined : value}
        name={auto === true ? "Auto" : (current?.name ?? "Pick a model")}
        {...props}
      >
        {auto === true || set === "" ? null : (
          <span className="truncate text-muted-foreground max-sm:sr-only">{set}</span>
        )}
      </ModelTrigger>
      <PopoverContent align={align} className="w-72 gap-0 p-0">
        {edited === undefined ? (
          <>
            {auto === undefined ? null : (
              <div className={cn("p-1.5", auto || "border-b")}>
                <Switch
                  label="Auto"
                  note="Picks a model for each task"
                  checked={auto}
                  onCheckedChange={(on) => onAutoChange?.(on)}
                />
              </div>
            )}
            {auto === true ? null : (
              <ul className="flex flex-col gap-0.5 p-1.5">
                {models.map((model) => {
                  const line = summarize(model, settings[model.id]);
                  return (
                    <li
                      key={model.id}
                      className={cn(
                        "flex items-center rounded-lg hover:bg-accent/60",
                        model.id === value && "bg-accent",
                      )}
                    >
                      <button
                        type="button"
                        aria-current={model.id === value ? "true" : undefined}
                        onClick={() => {
                          onValueChange(model.id);
                          setOpen(false);
                        }}
                        className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                      >
                        <ProviderIcon of={model.id} />
                        <span className="shrink-0">
                          <ModelName>{model.name}</ModelName>
                        </span>
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                          {line}
                        </span>
                        {model.id === value ? (
                          <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                        ) : null}
                      </button>
                      {model.settings === undefined || model.settings.length === 0 ? null : (
                        <button
                          type="button"
                          aria-label={`Settings of ${model.name}`}
                          onClick={() => setEditing(model.id)}
                          className="mr-1 grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
                        >
                          <SlidersHorizontalIcon aria-hidden className="size-3.5" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : (
          <Settings
            model={edited}
            settings={settings[edited.id]}
            onChange={(next) => onSettingsChange(edited.id, next)}
            onBack={() => setEditing(undefined)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
