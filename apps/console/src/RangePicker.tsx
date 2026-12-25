// The time the views are of: one of a few lengths up to now, or from one time to another.
import { CalendarClockIcon, CheckIcon, ChevronDownIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

import { boundsOf, fromFields, labelOf, PRESETS, toField } from "./range.ts";
import type { Range } from "./range.ts";

const field =
  "h-8 w-full min-w-0 rounded-lg bg-muted px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70 aria-invalid:ring-2 aria-invalid:ring-destructive/60 pointer-coarse:h-10 pointer-coarse:text-base";

const Custom = ({
  range,
  onChoose,
}: {
  readonly range: Range;
  readonly onChoose: (range: Range) => void;
}) => {
  const id = useId();
  const [fields, setFields] = useState(() => {
    const { start, end } = boundsOf(range, Date.now());
    return { from: toField(start), to: toField(end) };
  });
  const [problem, setProblem] = useState<string>();
  return (
    <form
      className="flex flex-col gap-2 border-t border-border px-1.5 pt-2.5 pb-1 text-[13px]"
      onSubmit={(event) => {
        event.preventDefault();
        const read = fromFields(fields.from, fields.to);
        if ("problem" in read) {
          setProblem(read.problem);
        } else {
          onChoose(read);
        }
      }}
    >
      {(["from", "to"] as const).map((each) => (
        <label key={each} className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{each === "from" ? "From" : "To"}</span>
          <input
            type="datetime-local"
            value={fields[each]}
            aria-invalid={problem !== undefined}
            aria-describedby={problem === undefined ? undefined : id}
            onChange={(event) => {
              setProblem(undefined);
              setFields({ ...fields, [each]: event.target.value });
            }}
            className={field}
          />
        </label>
      ))}
      {problem === undefined ? null : (
        <p id={id} role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      <Button type="submit" size="sm" variant="secondary" className="pointer-coarse:h-10">
        Use this time
      </Button>
    </form>
  );
};

export const RangePicker = ({
  range,
  onChange,
}: {
  readonly range: Range;
  readonly onChange: (range: Range) => void;
}) => {
  const [open, setOpen] = useState(false);
  const choose = (next: Range) => {
    setOpen(false);
    onChange(next);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg bg-muted px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70 aria-expanded:bg-accent pointer-coarse:h-10">
        <CalendarClockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="sr-only">Time: </span>
        <span className="truncate">{labelOf(range)}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 gap-1.5 p-1.5">
        <ul aria-label="Time">
          {PRESETS.map((preset) => {
            const chosen = preset.from === range.from;
            return (
              <li key={preset.from}>
                <button
                  type="button"
                  aria-current={chosen ? "true" : undefined}
                  onClick={() => choose({ from: preset.from })}
                  className={cn(
                    "flex h-8 w-full items-center rounded-md px-1.5 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10",
                    chosen && "font-medium",
                  )}
                >
                  {preset.label}
                  {chosen ? <CheckIcon aria-hidden className="ml-auto size-3.5" /> : null}
                </button>
              </li>
            );
          })}
        </ul>
        <Custom range={range} onChoose={choose} />
      </PopoverContent>
    </Popover>
  );
};
