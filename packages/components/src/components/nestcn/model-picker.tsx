"use client";

// A model and how hard it thinks, picked in one go: providers on a rail, models in the middle,
// the highlighted one's levels at the right. Arrows move through both, Enter takes both.
import { CheckIcon, ChevronDownIcon, LayoutGridIcon, SearchIcon, StarIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, PointerEvent, ReactNode } from "react";

import { AccentIcon, ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import type { EffortLevel } from "@/components/nestcn/effort";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface ModelChoice {
  /** Yours to choose, such as `claude/claude-opus-5-5`. Its icon is found by it. */
  readonly id: string;
  readonly name: string;
  /** Its levels, from the least to the most. */
  readonly efforts?: ReadonlyArray<EffortLevel> | undefined;
  readonly defaultEffort?: string | undefined;
  /** What stands beside its name: "New", a context size. */
  readonly note?: string | undefined;
}

export interface ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly icon?: ReactNode;
  /** What it is told apart by from another of its kind, on its icon: `#rrggbb`. */
  readonly color?: string | undefined;
  readonly models: ReadonlyArray<ModelChoice>;
  /** Why none of its models can run: "Not signed in". */
  readonly unavailable?: string | undefined;
}

export interface ModelPick {
  readonly model: string;
  readonly effort?: string | undefined;
}

const isMac = () =>
  typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.userAgent);

const NONE: ReadonlyArray<string> = [];
const FAVORITES = "★";
const ALL = "*";

interface Row {
  readonly provider: ModelProvider;
  readonly model: ModelChoice;
}

const keptEffort = (model: ModelChoice, wanted: string | undefined) =>
  model.efforts?.some((effort) => effort.id === wanted) === true ? wanted : model.defaultEffort;

/** A provider's icon in its color; with none of its own, the one `of` names. */
function IconOf({ provider, of }: { readonly provider: ModelProvider; readonly of: string }) {
  return (
    <AccentIcon color={provider.color}>{provider.icon ?? <ProviderIcon of={of} />}</AccentIcon>
  );
}

/** The name of the level a model is set to. */
function Effort({
  model,
  effort,
}: {
  readonly model: ModelChoice;
  readonly effort: string | undefined;
}) {
  const level = model.efforts?.find((each) => each.id === effort);
  return level === undefined ? null : (
    <span className="shrink-0 opacity-65 max-sm:sr-only">{level.label}</span>
  );
}

/** The button a picker opens from: the model, and what it is set to in a quieter tone. */
export function ModelTrigger({
  model,
  name,
  icon,
  children,
  className,
  ...props
}: ComponentProps<typeof PopoverTrigger> & {
  /** Whose icon it gets. */
  model: string | undefined;
  name: string;
  /** In place of that icon, for a provider that brings its own. */
  icon?: ReactNode;
}) {
  return (
    <PopoverTrigger
      aria-label={`Model: ${name}`}
      className={cn(
        "inline-flex h-8 min-w-0 items-center gap-2 rounded-lg px-2 text-[13px] outline-none transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/70 disabled:opacity-50 aria-expanded:bg-foreground/5",
        className,
      )}
      {...props}
    >
      {icon === undefined ? (
        model === undefined ? null : (
          <ProviderIcon of={model} className="size-3.5" />
        )
      ) : (
        <span className="shrink-0 [&_svg]:size-3.5">{icon}</span>
      )}
      <span className="truncate">
        <ModelName>{name}</ModelName>
      </span>
      {children}
      <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
    </PopoverTrigger>
  );
}

export function ModelPicker({
  providers,
  value,
  onValueChange,
  favorites = NONE,
  onFavoriteChange,
  align = "end",
  label = "Pick a model",
  showIcon = true,
  ...props
}: Omit<ComponentProps<"button">, "value" | "children" | "name"> & {
  providers: ReadonlyArray<ModelProvider>;
  value: ModelPick | undefined;
  onValueChange: (pick: ModelPick) => void;
  /** The ids of starred models, which get a stop of their own on the rail. */
  favorites?: ReadonlyArray<string> | undefined;
  onFavoriteChange?: ((model: string, favorite: boolean) => void) | undefined;
  align?: "start" | "center" | "end" | undefined;
  /** What it says while there is no `value`. */
  label?: string | undefined;
  /** Whether the button has its provider's icon: not where that stands beside it. */
  showIcon?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  const own = providers.find((provider) =>
    provider.models.some((model) => model.id === value?.model),
  );
  const current = own?.models.find((model) => model.id === value?.model);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ModelTrigger
        model={showIcon ? value?.model : undefined}
        name={current?.name ?? value?.model ?? label}
        icon={
          showIcon && own !== undefined && value !== undefined ? (
            <IconOf provider={own} of={value.model} />
          ) : undefined
        }
        {...props}
      >
        {current === undefined ? null : (
          <Effort model={current} effort={value?.effort ?? current.defaultEffort} />
        )}
      </ModelTrigger>
      <PopoverContent
        align={align}
        className="w-[min(33rem,calc(100vw-1rem))] gap-0 overflow-hidden p-0"
      >
        <Panel
          providers={providers}
          value={value}
          favorites={favorites}
          onFavoriteChange={onFavoriteChange}
          onPick={(pick) => {
            setOpen(false);
            onValueChange(pick);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** How long the pointer stays on a model before its levels show, in ms. */
const REST = 120;

function Panel({
  providers,
  value,
  favorites,
  onFavoriteChange,
  onPick,
}: {
  readonly providers: ReadonlyArray<ModelProvider>;
  readonly value: ModelPick | undefined;
  readonly favorites: ReadonlyArray<string>;
  readonly onFavoriteChange: ((model: string, favorite: boolean) => void) | undefined;
  readonly onPick: (pick: ModelPick) => void;
}) {
  const rows: ReadonlyArray<Row> = providers.flatMap((provider) =>
    provider.models.map((model) => ({ provider, model })),
  );
  const own = rows.find((row) => row.model.id === value?.model);
  const [rail, setRail] = useState(own?.provider.id ?? ALL);
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const inRail = (id: string) =>
    id === ALL
      ? rows
      : id === FAVORITES
        ? rows.filter((row) => favorites.includes(row.model.id))
        : rows.filter((row) => row.provider.id === id);
  const shown =
    words.length === 0
      ? inRail(rail)
      : rows.filter((row) => {
          const text = `${row.model.name} ${row.model.id} ${row.provider.name}`.toLowerCase();
          return words.every((word) => text.includes(word));
        });
  const indexIn = (list: ReadonlyArray<Row>) =>
    Math.max(
      0,
      list.findIndex((row) => row.model.id === value?.model),
    );
  const [active, setActive] = useState(() => indexIn(shown));
  const highlighted = shown[Math.min(active, shown.length - 1)];
  // The level shown for the highlighted model: the one moved to, else the one picking it keeps.
  const [moved, setMoved] = useState<ModelPick>();
  const effort =
    highlighted === undefined
      ? undefined
      : moved?.model === highlighted.model.id
        ? moved.effort
        : keptEffort(highlighted.model, value?.effort);
  // A row the pointer only crosses on its way to the levels is not the one they are for.
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pointed = useRef<number>(undefined);
  const unpoint = () => {
    pointed.current = undefined;
    clearTimeout(rest.current);
  };
  const point = (index: number, event: PointerEvent) => {
    // A row that scrolls under a still pointer is not pointed at.
    if (index === pointed.current || (event.movementX === 0 && event.movementY === 0)) {
      return;
    }
    unpoint();
    pointed.current = index;
    rest.current = setTimeout(() => setActive(index), REST);
  };
  useEffect(() => () => clearTimeout(rest.current), []);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, rail]);

  const take = (row: Row | undefined, level?: string) => {
    if (row === undefined || row.provider.unavailable !== undefined) {
      return;
    }
    const chosen = level ?? (row === highlighted ? effort : keptEffort(row.model, value?.effort));
    onPick({ model: row.model.id, effort: chosen });
  };

  const showRail = (id: string) => {
    setRail(id);
    setQuery("");
    setActive(indexIn(inRail(id)));
  };

  const levels = highlighted?.model.efforts ?? [];
  const onKeyDown = (event: KeyboardEvent) => {
    unpoint();
    const digit = Number(event.key);
    if ((event.metaKey || event.ctrlKey) && digit >= 1 && digit <= 9) {
      event.preventDefault();
      take(shown[digit - 1]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const by = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => Math.max(0, Math.min(shown.length - 1, index + by)));
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && query === "") {
      const at = levels.findIndex((level) => level.id === effort);
      const next = levels[Math.max(0, at + (event.key === "ArrowRight" ? 1 : -1))];
      if (highlighted !== undefined && next !== undefined) {
        event.preventDefault();
        setMoved({ model: highlighted.model.id, effort: next.id });
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      take(highlighted);
    }
  };

  const stop =
    "grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:bg-accent hover:text-foreground hover:[--icon-ground:var(--accent)] focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-accent aria-pressed:text-foreground aria-pressed:[--icon-ground:var(--accent)] [&_svg]:size-4";
  return (
    <div className="grid h-80 [--icon-ground:var(--popover)] sm:grid-rows-1 grid-cols-[3rem_minmax(0,1fr)] sm:grid-cols-[3rem_minmax(0,1fr)_8.5rem]">
      <div
        role="group"
        aria-label="Providers"
        className="row-span-2 flex flex-col items-center gap-0.5 overflow-y-auto border-r border-border py-1.5"
      >
        {favorites.length === 0 && onFavoriteChange === undefined ? null : (
          <button
            type="button"
            aria-label="Favorites"
            title="Favorites"
            aria-pressed={rail === FAVORITES}
            onClick={() => showRail(FAVORITES)}
            className={stop}
          >
            <StarIcon aria-hidden />
          </button>
        )}
        <button
          type="button"
          aria-label="All models"
          title="All models"
          aria-pressed={rail === ALL}
          onClick={() => showRail(ALL)}
          className={stop}
        >
          <LayoutGridIcon aria-hidden />
        </button>
        {providers.map((provider) => (
          <button
            key={provider.id}
            type="button"
            aria-label={provider.name}
            title={
              provider.unavailable === undefined
                ? provider.name
                : `${provider.name}: ${provider.unavailable}`
            }
            aria-pressed={rail === provider.id}
            onClick={() => showRail(provider.id)}
            className={cn(stop, provider.unavailable !== undefined && "opacity-45")}
          >
            <IconOf provider={provider} of={provider.id} />
          </button>
        ))}
      </div>
      <div className="flex min-h-0 min-w-0 flex-col">
        <label className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
          <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            type="text"
            aria-label="Search models"
            placeholder="Search models"
            value={query}
            onChange={(event) => {
              unpoint();
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </label>
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {shown.map((row, index) => {
            const { model, provider } = row;
            const starred = favorites.includes(model.id);
            return (
              <div
                key={model.id}
                data-active={row === highlighted}
                onPointerMove={(event) => point(index, event)}
                onPointerLeave={unpoint}
                className="group/model flex h-8 min-w-0 items-center rounded-md hover:bg-accent/60 data-[active=true]:bg-accent data-[active=true]:[--icon-ground:var(--accent)]"
              >
                <button
                  type="button"
                  aria-current={model.id === value?.model}
                  disabled={provider.unavailable !== undefined}
                  title={provider.unavailable}
                  onClick={() => take(row)}
                  className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 disabled:opacity-45"
                >
                  <span className="shrink-0 [&_svg]:size-3.5">
                    <IconOf provider={provider} of={model.id} />
                  </span>
                  <span className="truncate">
                    <ModelName>{model.name}</ModelName>
                  </span>
                  {model.note === undefined ? null : (
                    <span className="shrink-0 text-xs text-muted-foreground">{model.note}</span>
                  )}
                </button>
                {onFavoriteChange === undefined ? null : (
                  <button
                    type="button"
                    aria-label={starred ? `Unstar ${model.name}` : `Star ${model.name}`}
                    aria-pressed={starred}
                    onClick={() => onFavoriteChange(model.id, !starred)}
                    className="grid size-7 shrink-0 place-items-center text-muted-foreground opacity-0 outline-none group-hover/model:opacity-100 hover:text-foreground focus-visible:opacity-100 aria-pressed:opacity-100"
                  >
                    <StarIcon
                      aria-hidden
                      className={cn("size-3.5", starred && "fill-current text-warning")}
                    />
                  </button>
                )}
                <span className="grid w-8 shrink-0 place-items-center text-xs text-muted-foreground tabular-nums">
                  {model.id === value?.model ? (
                    <CheckIcon aria-label="Current" className="size-3.5 text-foreground" />
                  ) : index < 9 ? (
                    <span aria-hidden suppressHydrationWarning className="opacity-70">
                      {isMac() ? "⌘" : "^"}
                      {index + 1}
                    </span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {shown.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground">
              {rail === FAVORITES && words.length === 0
                ? "Star a model to keep it here."
                : "No model matches."}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex min-h-0 min-w-0 flex-col border-border max-sm:col-start-2 max-sm:border-t sm:border-l">
        <div className="flex h-10 shrink-0 items-center px-3 text-xs text-muted-foreground max-sm:hidden">
          Reasoning
        </div>
        <div className="flex min-h-0 gap-0.5 overflow-auto p-1.5 sm:flex-col sm:pt-0">
          {levels.map((level) => (
            <button
              key={level.id}
              type="button"
              aria-pressed={level.id === effort}
              onClick={() => take(highlighted, level.id)}
              className="flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-accent"
            >
              {level.label}
            </button>
          ))}
          {levels.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">No levels to set.</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
