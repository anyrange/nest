"use client";

// Where a message is written. While a run works, Enter steers it, ⌘Enter queues the message
// after it, and Esc stops it; `@`, `/` or any other trigger opens a menu of what it can name.
import { ArrowUpIcon, SquareIcon } from "lucide-react";
import { useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import type {
  ClipboardEvent,
  ComponentProps,
  DragEvent,
  KeyboardEvent,
  ReactNode,
  Ref,
} from "react";

import { cn } from "@/lib/utils";

export interface ComposerSuggestion {
  readonly id: string;
  readonly label: string;
  /** What tells it from others of its name: a folder, an age. */
  readonly detail?: string | undefined;
  readonly icon?: ReactNode;
  /** The heading it stands under. */
  readonly group?: string | undefined;
  /** What replaces the trigger and what was typed after it. Without one, that is removed. */
  readonly insert?: string | undefined;
}

export interface ComposerTrigger {
  /** The character that opens it, such as `@`. */
  readonly character: string;
  /** Only at the message's start, as a command is. */
  readonly atStart?: boolean | undefined;
  readonly search: (
    query: string,
  ) => ReadonlyArray<ComposerSuggestion> | Promise<ReadonlyArray<ComposerSuggestion>>;
  /** Called once one is picked, such as to attach it. */
  readonly onPick?: ((suggestion: ComposerSuggestion) => void) | undefined;
}

/** What a button outside the text does to it. */
export interface ComposerHandle {
  readonly focus: () => void;
  /** Writes at the caret, as if typed: a trigger's character opens its menu. */
  readonly insert: (text: string) => void;
}

interface OpenTrigger {
  readonly trigger: ComposerTrigger;
  readonly start: number;
  readonly query: string;
}

const triggerAt = (
  text: string,
  caret: number,
  triggers: ReadonlyArray<ComposerTrigger>,
): OpenTrigger | undefined => {
  const word = /\S*$/.exec(text.slice(0, caret))?.[0] ?? "";
  const start = caret - word.length;
  const trigger = triggers.find(
    (each) => word.startsWith(each.character) && (each.atStart !== true || start === 0),
  );
  return trigger === undefined
    ? undefined
    : { trigger, start, query: word.slice(trigger.character.length) };
};

export function Composer({
  value,
  onValueChange,
  onSend,
  onQueue,
  onStop,
  onFiles,
  running = false,
  disabled = false,
  sendable,
  triggers = [],
  attachments,
  start,
  end,
  placeholder,
  autoFocus = false,
  handle,
  className,
  ...props
}: Omit<ComponentProps<"form">, "children" | "onSubmit"> & {
  value: string;
  onValueChange: (value: string) => void;
  /** Sends the message, or steers the run in progress with it. */
  onSend: (text: string) => void;
  /** Keeps it for after the run in progress. */
  onQueue?: ((text: string) => void) | undefined;
  onStop?: (() => void) | undefined;
  /** Takes files that are pasted or dropped. */
  onFiles?: ((files: ReadonlyArray<File>) => void) | undefined;
  running?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Whether there is something to send; by default, whether there is text. */
  sendable?: boolean | undefined;
  triggers?: ReadonlyArray<ComposerTrigger> | undefined;
  /** What goes with the message, over the text. */
  attachments?: ReactNode;
  /** Its controls, at the left and at the right of the bar. */
  start?: ReactNode;
  end?: ReactNode;
  placeholder?: string | undefined;
  handle?: Ref<ComposerHandle> | undefined;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const menuId = useId();
  const [open, setOpen] = useState<OpenTrigger>();
  const [found, setFound] = useState<ReadonlyArray<ComposerSuggestion>>([]);
  const [active, setActive] = useState(0);
  const [dropping, setDropping] = useState(false);
  const canSend = (sendable ?? value.trim() !== "") && !disabled;

  useEffect(() => {
    if (open === undefined) {
      return;
    }
    let live = true;
    void Promise.resolve(open.trigger.search(open.query)).then(
      (results) => {
        if (live) {
          setFound(results);
          setActive(0);
        }
      },
      () => {
        if (live) {
          setFound([]);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [open]);

  const menu = open === undefined ? [] : found;

  const close = () => {
    setOpen(undefined);
    setFound([]);
  };

  const openAt = (text: string, caret: number) => {
    const next = triggerAt(text, caret, triggers);
    // What was found for another trigger is nothing to pick from for this one.
    if (next?.start !== open?.start || next?.trigger.character !== open?.trigger.character) {
      setFound([]);
    }
    setOpen(next);
  };

  const pick = (suggestion: ComposerSuggestion | undefined) => {
    if (open === undefined || suggestion === undefined) {
      return;
    }
    const before = value.slice(0, open.start);
    const after = value.slice(open.start + open.trigger.character.length + open.query.length);
    const insert = suggestion.insert === undefined ? "" : `${suggestion.insert} `;
    onValueChange(`${before}${insert}${after.replace(/^ /, "")}`);
    open.trigger.onPick?.(suggestion);
    close();
    requestAnimationFrame(() => {
      const caret = before.length + insert.length;
      area.current?.focus();
      area.current?.setSelectionRange(caret, caret);
    });
  };

  useImperativeHandle(handle, () => ({
    focus: () => area.current?.focus(),
    insert: (text) => {
      const at = area.current?.selectionStart ?? value.length;
      const before = value.slice(0, at);
      const written = `${before}${before === "" || /\s$/.test(before) ? "" : " "}${text}`;
      const next = `${written}${value.slice(area.current?.selectionEnd ?? at)}`;
      onValueChange(next);
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(written.length, written.length);
        openAt(next, written.length);
      });
    },
  }));

  const send = (queue: boolean) => {
    if (!canSend) {
      return;
    }
    const text = value.trim();
    if (queue && running && onQueue !== undefined) {
      onQueue(text);
    } else {
      onSend(text);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (menu.length > 0) {
      const move = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (move !== 0) {
        event.preventDefault();
        setActive((index) => (index + move + menu.length) % menu.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(menu[active]);
        return;
      }
    }
    if (event.key === "Escape") {
      if (open !== undefined) {
        event.preventDefault();
        close();
      } else if (running && onStop !== undefined) {
        event.preventDefault();
        onStop();
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send(event.metaKey || event.ctrlKey);
    }
  };

  const drop = {
    onDragOver: (event: DragEvent) => {
      if (onFiles !== undefined && event.dataTransfer.types.includes("Files")) {
        event.preventDefault();
        setDropping(true);
      }
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      // Crossing onto a child is not leaving: the pointer is still inside the box.
      const box = event.currentTarget.getBoundingClientRect();
      const inside =
        event.clientX > box.left &&
        event.clientX < box.right &&
        event.clientY > box.top &&
        event.clientY < box.bottom;
      if (!inside) {
        setDropping(false);
      }
    },
    onDrop: (event: DragEvent) => {
      if (onFiles !== undefined && event.dataTransfer.files.length > 0) {
        event.preventDefault();
        onFiles([...event.dataTransfer.files]);
      }
      setDropping(false);
    },
  };

  return (
    <form
      data-slot="composer"
      data-running={running ? "" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        send(false);
      }}
      {...drop}
      className={cn(
        "relative min-w-0 rounded-2xl border border-input bg-card text-sm transition-[border-color,box-shadow] focus-within:border-ring/70",
        dropping && "border-ring ring-3 ring-ring/25",
        className,
      )}
      {...props}
    >
      {open !== undefined && menu.length > 0 ? (
        <div
          id={menuId}
          role="listbox"
          aria-label="Suggestions"
          className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-y-auto rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
        >
          {menu.map((suggestion, index) => (
            <div key={suggestion.id} role="presentation">
              {suggestion.group !== undefined && suggestion.group !== menu[index - 1]?.group ? (
                <div className="px-2.5 pt-1.5 pb-1 text-xs text-muted-foreground">
                  {suggestion.group}
                </div>
              ) : null}
              <div
                id={`${menuId}-${index}`}
                ref={(element) => {
                  if (index === active) {
                    element?.scrollIntoView({ block: "nearest" });
                  }
                }}
                role="option"
                aria-selected={index === active}
                tabIndex={-1}
                onPointerMove={() => setActive(index)}
                // Before the text loses its focus.
                onPointerDown={(event) => {
                  event.preventDefault();
                  pick(suggestion);
                }}
                className="flex h-8 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 aria-selected:bg-accent [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
              >
                {suggestion.icon}
                <span className="shrink-0 truncate">{suggestion.label}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
                  {suggestion.detail}
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {attachments === undefined || attachments === null ? null : (
        <div className="px-3 pt-3">{attachments}</div>
      )}
      <textarea
        ref={area}
        rows={1}
        autoFocus={autoFocus}
        disabled={disabled}
        value={value}
        aria-label="Message"
        aria-autocomplete={triggers.length === 0 ? undefined : "list"}
        aria-controls={menu.length > 0 ? menuId : undefined}
        aria-activedescendant={menu.length > 0 ? `${menuId}-${active}` : undefined}
        placeholder={placeholder ?? (running ? "Say something to steer it" : "Ask for something")}
        onChange={(event) => {
          onValueChange(event.target.value);
          openAt(event.target.value, event.target.selectionStart);
        }}
        onBlur={close}
        onPaste={(event: ClipboardEvent) => {
          if (onFiles !== undefined && event.clipboardData.files.length > 0) {
            event.preventDefault();
            onFiles([...event.clipboardData.files]);
          }
        }}
        onKeyDown={onKeyDown}
        className="block field-sizing-content max-h-64 min-h-11 w-full resize-none bg-transparent px-4 pt-3 pb-1 leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-60"
      />
      <div className="flex min-w-0 items-center gap-1 px-2 pt-1 pb-2">
        <div className="flex min-w-0 items-center gap-0.5">{start}</div>
        <div className="ml-auto flex min-w-0 items-center gap-1">
          {end}
          {running && !canSend && onStop !== undefined ? (
            <button
              type="button"
              aria-label="Stop"
              title="Stop (Esc)"
              onClick={onStop}
              className="grid size-8 shrink-0 place-items-center rounded-full bg-foreground text-background outline-none transition-opacity hover:opacity-85 focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <SquareIcon aria-hidden className="size-3 fill-current" />
            </button>
          ) : (
            <button
              type="submit"
              aria-label={running ? "Steer" : "Send"}
              title={running ? "Steer (Enter)" : "Send (Enter)"}
              disabled={!canSend}
              className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground outline-none transition-opacity hover:opacity-85 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-30"
            >
              <ArrowUpIcon aria-hidden className="size-4" strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

/** A quiet button for the composer's bar. */
export function ComposerButton({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      data-slot="composer-button"
      className={cn(
        "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-foreground/8 aria-pressed:text-foreground disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  );
}
