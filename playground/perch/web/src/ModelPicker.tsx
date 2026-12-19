// The model and its reasoning, picked as in T3: a rail of favorites and harnesses on the left, a search and the
// models in the middle, the highlighted model's reasoning levels on the right. ⌘1–9 picks a model,
// ← and → its reasoning, Enter takes both.
import { Check, ChevronDown, LayoutGrid, Search, Sparkles, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { MaskIcon } from "./AddAgent.tsx";
import { findModel, modelsOf } from "./lib/model.ts";
import { ClaudeLogo, OpenAILogo, PiLogo } from "./logos.tsx";
import type { ModelChoice } from "./lib/model.ts";
import { toggleFavorite, useStore } from "./lib/store.ts";
import { useAnchored } from "./Picker.tsx";
import { hasMod, mod } from "./ui.tsx";

/** An added agent's icon from the ACP registry, else a spark (the demo's). */
const AgentIcon = ({ harness, size }: { readonly harness: string; readonly size: number }) => {
  const icon = useStore((state) => state.agents.find((agent) => agent.id === harness)?.icon);
  return icon === undefined ? (
    <Sparkles size={size} color="var(--ink-soft)" />
  ) : (
    <MaskIcon url={icon} size={size} />
  );
};

/** A harness's mark: its maker's logo, else an added agent's icon, else a spark. */
export const HarnessIcon = ({
  harness,
  size = 15,
}: {
  readonly harness: string;
  readonly size?: number;
}) => {
  switch (harness) {
    case "claude":
      return <ClaudeLogo size={size} />;
    case "codex":
      return <OpenAILogo size={size} />;
    case "pi":
      return <PiLogo size={size} />;
    default:
      return <AgentIcon harness={harness} size={size} />;
  }
};

const matches = (model: ModelChoice, query: string) => {
  const text = `${model.label} ${model.id} ${model.harnessLabel}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
    .every((word) => text.includes(word));
};

const effortOf = (model: ModelChoice, wanted: string | undefined) =>
  model.efforts.some((effort) => effort.id === wanted) ? wanted : model.defaultEffort;

const WIDTH = 560;
/** The rail's first stop: the starred models. */
const FAVORITES = "★";

const Popover = ({
  anchor,
  model,
  effort,
  onPick,
  onClose,
}: {
  readonly anchor: HTMLElement;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly onPick: (model: string, effort: string | undefined) => void;
  readonly onClose: () => void;
}) => {
  const catalog = useStore((state) => state.catalog);
  const hidden = useStore((state) => state.hiddenModels);
  const all = modelsOf(catalog).filter(
    (each) => hidden[each.id] === undefined || each.id === model,
  );
  const favorites = useStore((state) => state.favoriteModels);
  const harnesses = (catalog ?? []).map((entry) => entry.name);
  const ref = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const position = useAnchored(anchor, ref, WIDTH, "end", onClose);
  const current = findModel(catalog, model);
  // The rail: starred models first where there are any, as t3code opens it; else the harness.
  const [rail, setRail] = useState<string | undefined>(() =>
    favorites.length > 0 ? FAVORITES : current?.harness,
  );
  const [query, setQuery] = useState("");
  const inRail = (harness: string | undefined) =>
    harness === FAVORITES
      ? favorites.flatMap((id) => all.filter((each) => each.id === id))
      : all.filter((each) => harness === undefined || each.harness === harness);
  const shown = query.trim() === "" ? inRail(rail) : all.filter((each) => matches(each, query));
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      shown.findIndex((each) => each.id === model),
    ),
  );
  const highlighted = shown[active];
  // The reasoning shown: the current one for the current model, else what picking it would keep.
  const [reasoning, setReasoning] = useState<{
    readonly for: string;
    readonly id: string | undefined;
  }>();
  const shownEffort =
    highlighted === undefined
      ? undefined
      : reasoning?.for === highlighted.id
        ? reasoning.id
        : effortOf(highlighted, effort);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (choice: ModelChoice | undefined, chosenEffort?: string) => {
    if (choice === undefined || !choice.available) {
      return;
    }
    onClose();
    onPick(
      choice.id,
      chosenEffort ?? (reasoning?.for === choice.id ? reasoning.id : effortOf(choice, effort)),
    );
  };

  const moveEffort = (by: number) => {
    if (highlighted === undefined || highlighted.efforts.length === 0) {
      return;
    }
    const at = highlighted.efforts.findIndex((each) => each.id === shownEffort);
    const next =
      highlighted.efforts[Math.max(0, Math.min(highlighted.efforts.length - 1, at + by))];
    setReasoning({ for: highlighted.id, id: next?.id });
  };

  const showRail = (harness: string | undefined) => {
    setRail(harness);
    setQuery("");
    setActive(
      Math.max(
        0,
        inRail(harness).findIndex((each) => each.id === model),
      ),
    );
  };

  return createPortal(
    <div
      ref={ref}
      className="model-pop"
      role="dialog"
      aria-label="Model"
      style={{ left: position?.left ?? -9999, top: position?.top ?? -9999, width: WIDTH }}
    >
      <div className="model-rail">
        <button
          type="button"
          title="Favorites"
          aria-pressed={rail === FAVORITES}
          onClick={() => showRail(FAVORITES)}
        >
          <Star size={16} />
        </button>
        <button
          type="button"
          title="All models"
          aria-pressed={rail === undefined}
          onClick={() => showRail(undefined)}
        >
          <LayoutGrid size={16} />
        </button>
        <hr />
        {harnesses.map((harness) => {
          const entry = catalog?.find((each) => each.name === harness);
          return (
            <button
              key={harness}
              type="button"
              title={`${entry?.label ?? harness}${entry?.available === false ? " (unavailable)" : ""}`}
              aria-pressed={rail === harness}
              className={entry?.available === false ? "off" : undefined}
              onClick={() => showRail(harness)}
            >
              <HarnessIcon harness={harness} size={18} />
            </button>
          );
        })}
      </div>
      <div className="model-main">
        <label className="picker-search">
          <Search size={15} />
          <input
            autoFocus
            placeholder="Search models…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              const digit = Number(event.key);
              if (hasMod(event) && digit >= 1 && digit <= 9) {
                event.preventDefault();
                pick(shown[digit - 1]);
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => Math.min(shown.length - 1, index + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => Math.max(0, index - 1));
              } else if (event.key === "ArrowRight" && query === "") {
                event.preventDefault();
                moveEffort(1);
              } else if (event.key === "ArrowLeft" && query === "") {
                event.preventDefault();
                moveEffort(-1);
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(highlighted);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
          />
        </label>
        <div className="picker-list" ref={list}>
          {shown.map((each, index) => (
            <button
              key={each.id}
              type="button"
              data-index={index}
              className={`picker-row${each.available ? "" : " off"}`}
              data-active={index === active}
              title={each.available ? each.description : `${each.harnessLabel} is not available`}
              onMouseMove={() => setActive(index)}
              onClick={() => pick(each)}
            >
              <span className="picker-icon">
                <HarnessIcon harness={each.harness} />
              </span>
              <span className="picker-label">{each.label}</span>
              {each.id === model ? <Check size={14} className="picker-check" /> : null}
              <span
                role="button"
                tabIndex={-1}
                className={`model-star${favorites.includes(each.id) ? " on" : ""}`}
                title={favorites.includes(each.id) ? "Remove from favorites" : "Add to favorites"}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleFavorite(each.id);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.stopPropagation();
                    toggleFavorite(each.id);
                  }
                }}
              >
                <Star size={13} />
              </span>
              {index < 9 ? (
                <kbd className="model-key">
                  {mod}
                  {index + 1}
                </kbd>
              ) : null}
            </button>
          ))}
          {shown.length === 0 ? (
            <div className="picker-empty">
              {catalog === undefined
                ? "Reading the models…"
                : rail === FAVORITES && query.trim() === ""
                  ? "Star a model to keep it here."
                  : "No model matches."}
            </div>
          ) : null}
        </div>
      </div>
      <div className="model-side">
        <div className="model-side-head">
          <span>Reasoning</span>
          <span className="dim">{highlighted?.label}</span>
        </div>
        {highlighted === undefined || highlighted.efforts.length === 0 ? (
          <div className="picker-empty">This model has no levels.</div>
        ) : (
          highlighted.efforts.map((each) => (
            <button
              key={each.id}
              type="button"
              className="picker-row"
              data-active={each.id === shownEffort}
              onMouseEnter={() => setReasoning({ for: highlighted.id, id: each.id })}
              onClick={() => pick(highlighted, each.id)}
            >
              <span className="picker-label">{each.label}</span>
              {highlighted.id === model && each.id === effort ? (
                <Check size={14} className="picker-check" />
              ) : null}
            </button>
          ))
        )}
      </div>
    </div>,
    document.body,
  );
};

/** The composer's model button: the harness's mark, the model, its reasoning. */
export const ModelPicker = ({
  model,
  effort,
  onPick,
}: {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly onPick: (model: string, effort: string | undefined) => void;
}) => {
  const catalog = useStore((state) => state.catalog);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const choice = findModel(catalog, model);
  const effortLabel = choice?.efforts.find(
    (each) => each.id === (effort ?? choice.defaultEffort),
  )?.label;
  return (
    <>
      <button
        ref={setButton}
        type="button"
        className="picker model-button"
        title="Model and reasoning"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        {choice === undefined ? null : <HarnessIcon harness={choice.harness} size={14} />}
        <span className="label">
          {catalog === undefined ? "Loading models…" : (choice?.label ?? model ?? "Default model")}
        </span>
        {effortLabel === undefined ? null : <span className="label dim">{effortLabel}</span>}
        <ChevronDown size={12} className="dim" />
      </button>
      {open && button !== null ? (
        <Popover
          anchor={button}
          model={model}
          effort={effort}
          onPick={onPick}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
};
