"use client";

// An agent asks something only a person knows. One question with one choice is answered by
// choosing; several are walked through one at a time, so none is lost below the fold.
import { ArrowLeftIcon, CheckIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface QuestionItem {
  readonly id: string;
  readonly prompt: string;
  /** Without any, it is answered in words. */
  readonly options?: ReadonlyArray<QuestionOption> | undefined;
  readonly multiSelect?: boolean | undefined;
  /** Whether words are taken beside the options. */
  readonly allowFreeText?: boolean | undefined;
  readonly placeholder?: string | undefined;
}

/** Each question's answer by its id: an option's id or the words, or a list of them. */
export type QuestionAnswers = Readonly<Record<string, string | ReadonlyArray<string>>>;

export function Question({
  title,
  questions,
  onAnswer,
  onSkip,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title" | "children"> & {
  title?: ReactNode;
  questions: ReadonlyArray<QuestionItem>;
  /** Takes the answers. While its promise is pending the card waits. */
  onAnswer: (answers: QuestionAnswers) => void | Promise<void>;
  /** Lets the agent go on without an answer. */
  onSkip?: (() => void | Promise<void>) | undefined;
}) {
  const [at, setAt] = useState(0);
  const [chosen, setChosen] = useState<Readonly<Record<string, ReadonlyArray<string>>>>({});
  const [text, setText] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const promptId = useId();
  const prompt = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    // The button that was pressed belongs to the last question: focus goes to the new one.
    if (moved.current) {
      prompt.current?.focus();
    }
  }, [at]);

  const question = questions[at];
  if (question === undefined) {
    return null;
  }
  const options = question.options ?? [];
  const picked = chosen[question.id] ?? [];
  const words = (text[question.id] ?? "").trim();
  const last = at === questions.length - 1;
  const answerable = picked.length > 0 || words !== "";
  const takesText = options.length === 0 || question.allowFreeText === true;

  const settle = async (send: () => void | Promise<void>) => {
    setBusy(true);
    setFailed(false);
    try {
      await send();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const go = (to: number) => {
    moved.current = true;
    setAt(to);
  };

  const next = (choices = chosen) => {
    if (!last) {
      go(at + 1);
      return;
    }
    const answers: Record<string, string | ReadonlyArray<string>> = {};
    for (const each of questions) {
      const typed = (text[each.id] ?? "").trim();
      const ids = choices[each.id] ?? [];
      if (each.multiSelect === true) {
        answers[each.id] = typed === "" ? ids : [...ids, typed];
      } else {
        answers[each.id] = typed === "" ? (ids[0] ?? "") : typed;
      }
    }
    void settle(() => onAnswer(answers));
  };

  const choose = (option: QuestionOption) => {
    if (busy) {
      return;
    }
    if (question.multiSelect === true) {
      setChosen({
        ...chosen,
        [question.id]: picked.includes(option.id)
          ? picked.filter((id) => id !== option.id)
          : [...picked, option.id],
      });
      return;
    }
    const choices = { ...chosen, [question.id]: [option.id] };
    setChosen(choices);
    setText({ ...text, [question.id]: "" });
    next(choices);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // A key held down would answer the questions after this one too.
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const option = options[Number(event.key) - 1];
    if (option !== undefined) {
      event.preventDefault();
      choose(option);
    }
  };

  return (
    <section
      aria-labelledby={promptId}
      data-slot="question"
      onKeyDown={onKeyDown}
      className={cn(
        "group/question min-w-0 rounded-2xl border border-border bg-background text-sm",
        className,
      )}
      {...props}
    >
      <header className="flex items-baseline gap-2.5 px-4 pt-3.5 text-[13px] text-muted-foreground">
        <MessageCircleQuestionIcon aria-hidden className="size-4 shrink-0 self-center" />
        <span className="min-w-0 truncate">{title ?? "A question for you"}</span>
        {questions.length === 1 ? null : (
          <span className="ml-auto shrink-0 text-xs tabular-nums">
            {at + 1} of {questions.length}
          </span>
        )}
      </header>
      <div className="px-4 pt-2">
        <h3
          id={promptId}
          ref={prompt}
          tabIndex={-1}
          className="leading-relaxed font-medium text-pretty outline-none"
        >
          {question.prompt}
        </h3>
        {options.length === 0 ? null : (
          <div
            role={question.multiSelect === true ? "group" : undefined}
            className="-mx-2 mt-2 flex flex-col gap-0.5"
          >
            {options.map((option, index) => {
              const on = picked.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={on}
                  // Not `disabled`, which would drop the focus the number keys need.
                  aria-disabled={busy}
                  onClick={(event) => {
                    // The next question's options come under the pointer: the second click of a
                    // double click is not an answer to it.
                    if (question.multiSelect === true || event.detail < 2) {
                      choose(option);
                    }
                  }}
                  className="group/option flex min-w-0 items-start gap-3 rounded-lg px-2 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-accent"
                >
                  <kbd className="grid size-5 shrink-0 place-items-center rounded-md bg-secondary font-sans text-xs text-muted-foreground tabular-nums group-aria-pressed/option:bg-primary group-aria-pressed/option:text-primary-foreground">
                    {on ? <CheckIcon aria-hidden className="size-3" /> : index + 1}
                  </kbd>
                  <span className="min-w-0">
                    <span className="block leading-5">{option.label}</span>
                    {option.description === undefined ? null : (
                      <span className="block text-[13px] leading-snug text-muted-foreground">
                        {option.description}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {takesText ? (
          <textarea
            // A new question gets a new field, not the last one's height.
            key={question.id}
            rows={1}
            aria-label={options.length === 0 ? question.prompt : "Another answer"}
            placeholder={
              question.placeholder ?? (options.length === 0 ? "Your answer" : "Something else")
            }
            value={text[question.id] ?? ""}
            disabled={busy}
            onChange={(event) => {
              const { value } = event.target;
              setText({ ...text, [question.id]: value });
              if (question.multiSelect !== true && value !== "") {
                setChosen({ ...chosen, [question.id]: [] });
              }
            }}
            onKeyDown={(event) => {
              // A digit typed here is a digit, not a choice.
              event.stopPropagation();
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (answerable) {
                  next();
                }
              }
            }}
            className="mt-2.5 block field-sizing-content max-h-40 w-full resize-none rounded-lg border border-input bg-transparent px-3 py-1.5 leading-relaxed outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30"
          />
        ) : null}
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-4 py-3.5">
        {at === 0 ? null : (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => go(at - 1)}>
            <ArrowLeftIcon aria-hidden />
            Back
          </Button>
        )}
        {/* A single choice sends itself; the button is for what has to be finished. */}
        {takesText || question.multiSelect === true || answerable ? (
          <Button size="sm" disabled={busy || !answerable} onClick={() => next()}>
            {last ? "Answer" : "Next"}
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">
            Click one
            <span className="hidden group-focus-within/question:inline">, or press its number</span>
          </span>
        )}
        {onSkip === undefined ? null : (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void settle(onSkip)}
            className="ml-auto"
          >
            Skip
          </Button>
        )}
        {failed ? (
          <p role="alert" className="basis-full text-xs text-destructive">
            The answer did not reach the agent. Try again.
          </p>
        ) : null}
      </footer>
    </section>
  );
}

/** What was answered: a line where the card was. */
export function QuestionOutcome({
  prompt,
  answer,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  prompt: ReactNode;
  /** Without one, it was skipped. */
  answer?: ReactNode;
}) {
  return (
    <div
      data-slot="question-outcome"
      className={cn("flex min-w-0 items-baseline gap-2 text-[13px]", className)}
      {...props}
    >
      <span className="min-w-0 truncate text-muted-foreground">{prompt}</span>
      <span className="max-w-3/5 shrink-0 truncate">{answer ?? "Skipped"}</span>
    </div>
  );
}
