"use client";

import { ArrowUpIcon, MicIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { Elapsed, Shimmer } from "@/components/nestcn/working";
import { cn } from "@/lib/utils";

/** The last moments of a sound as bars, the newest at the right. */
export function Waveform({
  level,
  bars = 32,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** How loud it is now, from 0 to 1. Each new value moves the bars on by one. */
  level: number;
  bars?: number | undefined;
}) {
  const box = useRef<HTMLDivElement>(null);
  const levels = useRef<Array<number>>([]);
  // Written to the bars directly: it changes many times a second, and nothing else does.
  useEffect(() => {
    levels.current = [...levels.current, level].slice(-bars);
    const elements = box.current?.children ?? [];
    for (let index = 0; index < elements.length; index++) {
      const at = levels.current[levels.current.length - bars + index] ?? 0;
      elements[index]?.setAttribute(
        "style",
        `transform: scaleY(${Math.max(0.12, at)}); opacity: ${0.35 + at * 0.65}`,
      );
    }
  }, [level, bars]);
  return (
    <div
      ref={box}
      aria-hidden
      data-slot="waveform"
      className={cn(
        "flex h-5 min-w-0 items-center justify-end gap-[2px] overflow-hidden",
        className,
      )}
      {...props}
    >
      {Array.from({ length: bars }, (_, index) => (
        <span
          key={index}
          className="h-full w-[2px] shrink-0 rounded-full bg-current transition-transform duration-75 motion-reduce:transition-none"
          style={{ transform: "scaleY(0.12)", opacity: 0.35 }}
        />
      ))}
    </div>
  );
}

/** The time since it came to the page. */
function Clock(props: Omit<ComponentProps<typeof Elapsed>, "since">) {
  const [since] = useState(() => Date.now());
  return <Elapsed since={since} {...props} />;
}

export type VoiceState = "idle" | "listening" | "transcribing";

/** A microphone button that becomes a strip with the sound, its time, and two ways out. */
export function VoiceInput({
  state,
  level,
  onStart,
  onCancel,
  onFinish,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  state: VoiceState;
  /** How loud it is now, from 0 to 1: `useMicrophone` has it. */
  level: number;
  onStart: () => void;
  onCancel: () => void;
  onFinish: () => void;
}) {
  const button =
    "grid size-7 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/70 [&_svg]:size-3.5";
  if (state === "idle") {
    return (
      <div data-slot="voice-input" className={className} {...props}>
        <button
          type="button"
          aria-label="Dictate"
          title="Dictate"
          onClick={onStart}
          className={cn(
            button,
            "size-8 text-muted-foreground hover:bg-foreground/5 hover:text-foreground [&_svg]:size-4",
          )}
        >
          <MicIcon aria-hidden />
        </button>
      </div>
    );
  }
  return (
    <div
      data-slot="voice-input"
      className={cn(
        "inline-flex h-8 min-w-0 items-center gap-2 rounded-full bg-foreground/6 p-0.5",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        aria-label="Cancel dictation"
        title="Cancel"
        onClick={onCancel}
        className={cn(button, "text-muted-foreground hover:bg-foreground/8 hover:text-foreground")}
      >
        <XIcon aria-hidden />
      </button>
      {state === "listening" ? (
        <>
          <Waveform level={level} className="text-foreground" />
          <Clock className="min-w-8 shrink-0 text-right text-xs text-muted-foreground" />
        </>
      ) : (
        <Shimmer className="px-1 text-[13px]">Writing it down</Shimmer>
      )}
      <button
        type="button"
        aria-label="Finish dictation"
        title="Finish"
        disabled={state === "transcribing"}
        onClick={onFinish}
        className={cn(
          button,
          "bg-primary text-primary-foreground hover:opacity-85 disabled:opacity-30",
        )}
      >
        <ArrowUpIcon aria-hidden />
      </button>
    </div>
  );
}
