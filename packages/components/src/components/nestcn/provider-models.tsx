"use client";

// A provider's models: which of them the pickers show, which are favourites, how much each holds
// and how hard it thinks by default, the order they are in, and those a person added because their
// provider does not list them.
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, SearchIcon, StarIcon, XIcon } from "lucide-react";
import { createContext, use, useMemo, useState } from "react";
import type { ComponentProps, SyntheticEvent } from "react";

import { ModelName } from "@/components/nestcn/provider-icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatTokens } from "@/lib/agent-format";
import type { ProviderModel } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

/** With more than this many, there is a search. */
const MANY = 8;

interface Context {
  /** Those the search left. */
  readonly models: ReadonlyArray<ProviderModel>;
  readonly total: number;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly favorites: ReadonlySet<string>;
  readonly onShownChange: (models: ReadonlyArray<ProviderModel>, shown: boolean) => void;
  readonly onFavoriteChange?: ((model: ProviderModel, favorite: boolean) => void) | undefined;
  readonly onAdd?: ((id: string) => void) | undefined;
  readonly onRemove?: ((model: ProviderModel) => void) | undefined;
  /** Moves one a place up or down. Not there while a search leaves some out. */
  readonly onMove?: ((model: ProviderModel, by: -1 | 1) => void) | undefined;
}

const ModelsContext = createContext<Context | null>(null);

const useModels = (): Context => {
  const context = use(ModelsContext);
  if (context === null) {
    throw new Error("ProviderModels components must be used within ProviderModels.Root.");
  }
  return context;
};

const NONE: ReadonlyArray<string> = [];

function Root({
  models: all,
  favorites: starred = NONE,
  onShownChange,
  onFavoriteChange,
  onAdd,
  onRemove,
  onMove,
  className,
  ...props
}: ComponentProps<"div"> &
  Pick<Context, "onShownChange" | "onFavoriteChange" | "onAdd" | "onRemove" | "onMove"> & {
    models: ReadonlyArray<ProviderModel>;
    /** The ids of the favourites. */
    favorites?: ReadonlyArray<string> | undefined;
  }) {
  const [query, setQuery] = useState("");
  const context = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return {
      models: all.filter(({ id, name }) => {
        const text = `${id} ${name}`.toLowerCase();
        return words.every((word) => text.includes(word));
      }),
      total: all.length,
      query,
      setQuery,
      favorites: new Set(starred),
      onShownChange,
      onFavoriteChange,
      onAdd,
      onRemove,
      onMove: words.length === 0 ? onMove : undefined,
    };
  }, [all, starred, query, onShownChange, onFavoriteChange, onAdd, onRemove, onMove]);
  return (
    <ModelsContext value={context}>
      <div
        data-slot="provider-models"
        className={cn("flex min-w-0 flex-col gap-2 text-[13px]", className)}
        {...props}
      />
    </ModelsContext>
  );
}

/** A search, once there are many, and a switch for all it found. */
function Search({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const { models, total, query, setQuery, onShownChange } = useModels();
  // It stays while there is something in it to clear.
  if (total <= MANY && query === "") {
    return null;
  }
  const shown = models.some(({ hidden }) => hidden !== true);
  return (
    <div
      data-slot="provider-models-search"
      className={cn("flex min-w-0 items-center gap-2", className)}
      {...props}
    >
      <div className="relative min-w-0 flex-1">
        <SearchIcon
          aria-hidden
          className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label="Search models"
          placeholder={`Search ${total} models`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="pl-8.5 text-[13px] md:text-[13px]"
        />
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={models.length === 0}
        onClick={() => onShownChange(models, !shown)}
      >
        {shown ? "Hide" : "Show"} {query.trim() === "" ? "all" : "these"}
      </Button>
    </div>
  );
}

const MOVES = [
  { by: -1, to: "up", Icon: ArrowUpIcon },
  { by: 1, to: "down", Icon: ArrowDownIcon },
] as const;

function Row({
  model,
  index,
  onMoved,
}: {
  readonly model: ProviderModel;
  readonly index: number;
  /** Given what to say of a move. */
  readonly onMoved: (said: string) => void;
}) {
  const { favorites, total, onShownChange, onFavoriteChange, onRemove, onMove } = useModels();
  const { id, name, hidden = false, custom = false, contextWindow, efforts, defaultEffort } = model;
  const favorite = favorites.has(id);
  const effort = efforts?.find((level) => level.id === defaultEffort)?.label;
  return (
    <li className="group/model flex h-9 min-w-0 items-center gap-2">
      {onFavoriteChange === undefined ? null : (
        <button
          type="button"
          aria-label={`Favourite ${name}`}
          aria-pressed={favorite}
          onClick={() => onFavoriteChange(model, !favorite)}
          className="-ml-1 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground/60 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:text-foreground"
        >
          <StarIcon aria-hidden className={cn("size-3.5", favorite && "fill-current")} />
        </button>
      )}
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span
          title={model.description}
          className={cn("min-w-0 truncate", hidden && "text-muted-foreground")}
        >
          <ModelName>{name}</ModelName>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {[
            custom ? "Added" : undefined,
            contextWindow === undefined ? undefined : formatTokens(contextWindow),
            effort,
          ]
            .filter((part) => part !== undefined)
            .join(" · ")}
        </span>
      </span>
      {onMove === undefined || total < 2 ? null : (
        <span className="flex shrink-0 opacity-0 group-focus-within/model:opacity-100 group-hover/model:opacity-100 pointer-coarse:opacity-100">
          {MOVES.map(({ by, to, Icon }) => {
            const end = index + by < 0 || index + by >= total;
            return (
              <Button
                key={to}
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`Move ${name} ${to}`}
                title={`Move ${to}`}
                // Not `disabled`, which would drop the focus of who moves it to the end.
                aria-disabled={end}
                onClick={() => {
                  if (!end) {
                    onMove(model, by);
                    onMoved(`${name} is now ${index + by + 1} of ${total}`);
                  }
                }}
                className="text-muted-foreground aria-disabled:opacity-30"
              >
                <Icon aria-hidden />
              </Button>
            );
          })}
        </span>
      )}
      {custom && onRemove !== undefined ? (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={`Remove ${name}`}
          onClick={() => onRemove(model)}
        >
          <XIcon aria-hidden />
        </Button>
      ) : null}
      <Switch
        size="sm"
        aria-label={`Show ${name} in pickers`}
        checked={!hidden}
        onCheckedChange={(shown) => onShownChange([model], shown)}
      />
    </li>
  );
}

function List({ className, ...props }: Omit<ComponentProps<"ul">, "children">) {
  const { models, query } = useModels();
  const [said, setSaid] = useState("");
  return models.length === 0 ? (
    <p className="py-1 text-muted-foreground">
      {query.trim() === "" ? "It lists no models." : `No model is called “${query.trim()}”.`}
    </p>
  ) : (
    <>
      <ul
        data-slot="provider-models-list"
        className={cn(
          "-mr-2 flex max-h-72 min-w-0 flex-col overflow-y-auto overscroll-contain pr-2",
          className,
        )}
        {...props}
      >
        {models.map((model, index) => (
          <Row key={model.id} model={model} index={index} onMoved={setSaid} />
        ))}
      </ul>
      <span role="status" className="sr-only">
        {said}
      </span>
    </>
  );
}

/** A line to add one its provider does not list, by its id. */
function Add({ className, ...props }: Omit<ComponentProps<"form">, "children" | "onSubmit">) {
  const { onAdd } = useModels();
  const [id, setId] = useState("");
  if (onAdd === undefined) {
    return null;
  }
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (id.trim() !== "") {
      onAdd(id.trim());
      setId("");
    }
  };
  return (
    <form
      data-slot="provider-models-add"
      onSubmit={submit}
      className={cn("flex min-w-0 gap-2", className)}
      {...props}
    >
      <Input
        aria-label="The id of a model to add"
        placeholder="Add a model by its id"
        value={id}
        onChange={(event) => setId(event.target.value)}
        spellCheck={false}
        className="font-mono text-xs placeholder:font-sans placeholder:text-[13px] md:text-xs"
      />
      <Button type="submit" variant="outline" disabled={id.trim() === ""}>
        <PlusIcon aria-hidden />
        Add
      </Button>
    </form>
  );
}

function Models(props: Omit<ComponentProps<typeof Root>, "children">) {
  return (
    <Root {...props}>
      <Search />
      <List />
      <Add />
    </Root>
  );
}

Models.displayName = "ProviderModels";
Root.displayName = "ProviderModels.Root";
Search.displayName = "ProviderModels.Search";
List.displayName = "ProviderModels.List";
Add.displayName = "ProviderModels.Add";

export const ProviderModels = Object.assign(Models, { Root, Search, List, Add });
