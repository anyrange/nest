"use client";

// Models compared as they are pointed at: a list, and beside it what the highlighted one is good
// at, how fast it is and what it costs.
import { CheckIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ComponentProps } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { ModelTrigger } from "@/components/nestcn/model-picker";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface ScoredModel {
  readonly id: string;
  readonly name: string;
  readonly summary?: string | undefined;
  /** By what is scored, in the order shown, from 0 to 5: `{ Intelligence: 5, Speed: 2, Cost: 4 }`. */
  readonly scores: Readonly<Record<string, number>>;
  /** The size of its window, in tokens. */
  readonly context?: number | undefined;
  /** Dollars for a million tokens, in and out. */
  readonly price?: { readonly input: number; readonly output: number } | undefined;
}

const PIPS = [1, 2, 3, 4, 5];

function Score({ name, score }: { readonly name: string; readonly score: number }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="text-muted-foreground">{name}</dt>
      <dd role="img" aria-label={`${score} of 5`} className="flex w-24 gap-0.5">
        {PIPS.map((pip) => (
          <span
            key={pip}
            className={cn(
              "h-1.5 flex-1 rounded-full transition-colors motion-reduce:transition-none",
              pip <= score ? "bg-foreground/80" : "bg-foreground/12",
            )}
          />
        ))}
      </dd>
    </div>
  );
}

/** One model's card. */
export function ModelScorecard({
  model,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & { model: ScoredModel }) {
  return (
    <div
      data-slot="model-scorecard"
      className={cn("flex min-w-0 flex-col gap-3 text-xs", className)}
      {...props}
    >
      <div className="flex items-center gap-2 text-[13px] font-medium">
        <ProviderIcon of={model.id} />
        <ModelName>{model.name}</ModelName>
      </div>
      {model.summary === undefined ? null : (
        <p className="leading-relaxed text-muted-foreground">{model.summary}</p>
      )}
      <dl className="flex flex-col gap-2">
        {Object.entries(model.scores).map(([name, score]) => (
          <Score key={name} name={name} score={score} />
        ))}
        {model.context === undefined ? null : (
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Context</dt>
            <dd className="tabular-nums">{formatTokens(model.context)}</dd>
          </div>
        )}
        {model.price === undefined ? null : (
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Per 1M tokens</dt>
            <dd className="tabular-nums">
              ${model.price.input} in, ${model.price.output} out
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function ModelScorecards({
  models,
  value,
  onValueChange,
  align = "start",
  ...props
}: Omit<ComponentProps<typeof ModelTrigger>, "value" | "children" | "model" | "name"> & {
  models: ReadonlyArray<ScoredModel>;
  value: string;
  onValueChange: (id: string) => void;
  align?: "start" | "center" | "end" | undefined;
}) {
  const name = useId();
  const [open, setOpen] = useState(false);
  const [pointed, setPointed] = useState<string>();
  const current = models.find(({ id }) => id === value);
  const shown = models.find(({ id }) => id === pointed) ?? current ?? models[0];
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setPointed(undefined);
      }}
    >
      <ModelTrigger model={current?.id} name={current?.name ?? "Pick a model"} {...props} />
      <PopoverContent
        align={align}
        className="grid w-[min(30rem,calc(100vw-1rem))] gap-0 p-0 sm:grid-cols-[minmax(0,1fr)_15rem]"
      >
        <fieldset
          className="flex min-w-0 flex-col gap-0.5 p-1.5"
          onPointerLeave={() => setPointed(undefined)}
        >
          <legend className="sr-only">Models</legend>
          {models.map((model) => (
            <label
              key={model.id}
              onPointerEnter={() => setPointed(model.id)}
              onClick={(event) => {
                if (event.detail > 0) {
                  setOpen(false);
                }
              }}
              className="flex h-8 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-accent/60 has-checked:bg-accent has-focus-visible:ring-2 has-focus-visible:ring-ring/70"
            >
              <input
                type="radio"
                name={name}
                value={model.id}
                checked={model.id === value}
                onChange={() => {
                  setPointed(undefined);
                  onValueChange(model.id);
                }}
                className="sr-only"
              />
              <ProviderIcon of={model.id} />
              <span className="min-w-0 flex-1 truncate">
                <ModelName>{model.name}</ModelName>
              </span>
              {model.id === value ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
            </label>
          ))}
        </fieldset>
        {shown === undefined ? null : (
          <ModelScorecard
            model={shown}
            className="border-border p-3.5 max-sm:border-t sm:min-h-56 sm:border-l"
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
