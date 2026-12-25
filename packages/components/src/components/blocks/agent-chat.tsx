"use client";

// A thread with an agent, from the message to the composer. The turns here are samples, and an
// answer comes from a timer: replace both with your own runs.
import { GitBranchIcon, GitForkIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { AccessPicker } from "@/components/nestcn/access-picker";
import type { Access } from "@/components/nestcn/access-picker";
import { Activity } from "@/components/nestcn/activity";
import { Approval, ApprovalOutcome } from "@/components/nestcn/approval";
import type { ApprovalDecision } from "@/components/nestcn/approval";
import { Attachments } from "@/components/nestcn/attachments";
import type { Attachment } from "@/components/nestcn/attachments";
import { Composer, ComposerButton } from "@/components/nestcn/composer";
import { ContextMeter } from "@/components/nestcn/context-meter";
import { Conversation } from "@/components/nestcn/conversation";
import { CopyButton } from "@/components/nestcn/copy-button";
import { DiffStat, EditDiff } from "@/components/nestcn/diff";
import { Markdown } from "@/components/nestcn/markdown";
import { UserMessage } from "@/components/nestcn/message";
import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick, ModelProvider } from "@/components/nestcn/model-picker";
import { Queue } from "@/components/nestcn/queue";
import { RunFooter } from "@/components/nestcn/run-footer";
import { Terminal } from "@/components/nestcn/terminal";
import { ThreadAction } from "@/components/nestcn/thread-list";
import { ToolCall } from "@/components/nestcn/tool-call";
import { Working } from "@/components/nestcn/working";
import { cn } from "@/lib/utils";

const efforts = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];

const providers: ReadonlyArray<ModelProvider> = [
  {
    id: "claude",
    name: "Claude Code",
    models: [
      { id: "claude/claude-opus-5-5", name: "Opus 5.5", efforts, defaultEffort: "high" },
      { id: "claude/claude-sonnet-5-5", name: "Sonnet 5.5", efforts, defaultEffort: "medium" },
    ],
  },
  {
    id: "codex",
    name: "Codex",
    models: [
      { id: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", efforts, defaultEffort: "medium" },
    ],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    models: [
      {
        id: "antigravity/gemini-4-carbon",
        name: "Gemini 4 Carbon",
        efforts,
        defaultEffort: "medium",
      },
    ],
  },
];

const answer = `The discount was taken off twice: once in \`applyCoupon\` and again when the total was rounded.

- \`total.ts\` now takes it off once, before tax.
- The test covers an expired coupon, a valid one, and none.`;

function FirstTurn() {
  const [decision, setDecision] = useState<ApprovalDecision>();
  return (
    <article className="flex flex-col gap-4">
      <UserMessage>
        The checkout total is wrong when a coupon has expired. Can you fix it?
      </UserMessage>
      <div className="flex flex-col gap-3.5">
        <Activity
          calls={[
            { kind: "search", target: "applyCoupon(" },
            { kind: "read", target: "src/checkout/total.ts" },
            { kind: "read", target: "src/checkout/coupon.ts" },
          ]}
          durationMs={9400}
        >
          <ToolCall kind="search" title="Searched for" target="applyCoupon(" durationMs={90} />
          <ToolCall kind="read" title="Read" target="src/checkout/total.ts" durationMs={34} />
          <ToolCall kind="read" title="Read" target="src/checkout/coupon.ts" durationMs={28} />
        </Activity>
        <ToolCall
          kind="edit"
          title="Edited"
          target="src/checkout/total.ts"
          durationMs={52}
          meta={<DiffStat additions={2} deletions={2} />}
        >
          <EditDiff
            path="src/checkout/total.ts"
            before={
              "const discounted = applyCoupon(sum, coupon);\nreturn round(discounted - discount(coupon));\n"
            }
            after={
              "const valid = isExpired(coupon) ? undefined : coupon;\nreturn round(applyCoupon(sum, valid));\n"
            }
          />
        </ToolCall>
        <Markdown>{answer}</Markdown>
        {decision === undefined ? (
          <Approval
            title="Run a command"
            allowAlways="pnpm test in this project"
            onDecide={setDecision}
          >
            <Terminal command="pnpm test checkout" />
          </Approval>
        ) : (
          <ApprovalOutcome outcome={decision} title="pnpm test checkout" />
        )}
      </div>
      {decision === undefined ? null : (
        <RunFooter
          model={{ id: "claude/claude-opus-5-5", name: "Opus 5.5" }}
          effort="High"
          durationMs={48_000}
          tokens={31_400}
        >
          <CopyButton text={answer} label="Copy reply" />
          <ThreadAction icon={<GitForkIcon />} label="Fork from here" />
        </RunFooter>
      )}
    </article>
  );
}

/** Gives back the memory of pictures no longer shown. */
const release = (gone: ReadonlyArray<Attachment>) => {
  for (const { url } of gone) {
    if (url !== undefined) {
      URL.revokeObjectURL(url);
    }
  }
};

interface Turn {
  readonly id: number;
  readonly text: string;
  readonly startedAt: number;
  readonly state: "working" | "done" | "stopped";
}

export function AgentChat({
  title = "Fix the coupon total",
  branch = "fix/coupon-total",
  className,
  ...props
}: Omit<ComponentProps<"section">, "children" | "title"> & {
  title?: string | undefined;
  branch?: string | undefined;
}) {
  const [turns, setTurns] = useState<ReadonlyArray<Turn>>([]);
  const [queued, setQueued] = useState<ReadonlyArray<{ id: string; text: string }>>([]);
  const [text, setText] = useState("");
  const [access, setAccess] = useState<Access>("workspace");
  const [model, setModel] = useState<ModelPick>({
    model: "claude/claude-opus-5-5",
    effort: "high",
  });
  const [attachments, setAttachments] = useState<ReadonlyArray<Attachment>>([]);
  // How many there ever were: two files may have one name.
  const added = useRef(0);
  const attached = useRef(attachments);
  useEffect(() => {
    attached.current = attachments;
  }, [attachments]);
  useEffect(() => () => release(attached.current), []);
  const files = useRef<HTMLInputElement>(null);
  const working = turns.find(({ state }) => state === "working");

  const send = (message: string) =>
    setTurns((was) => [
      ...was,
      { id: was.length, text: message, startedAt: Date.now(), state: "working" },
    ]);
  const finish = (state: "done" | "stopped") =>
    setTurns((was) => was.map((turn) => (turn.state === "working" ? { ...turn, state } : turn)));

  // The sample's agent: it answers after a while, then takes what is next in the queue.
  useEffect(() => {
    const timer =
      working === undefined
        ? setTimeout(() => {
            const next = queued[0];
            if (next !== undefined) {
              setQueued(queued.slice(1));
              send(next.text);
            }
          }, 300)
        : setTimeout(() => finish("done"), 3000);
    return () => clearTimeout(timer);
  }, [working, queued]);

  const attach = (picked: ReadonlyArray<File>) => {
    const next = picked.map((file) => ({
      id: `${added.current++}`,
      kind: file.type.startsWith("image/") ? ("image" as const) : ("file" as const),
      name: file.name,
      url: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    }));
    setAttachments((was) => [...was, ...next]);
  };
  const drop = (id: string) => setQueued((was) => was.filter((each) => each.id !== id));

  return (
    <section
      data-slot="agent-chat"
      className={cn("flex h-full min-h-0 min-w-0 flex-col bg-background", className)}
      {...props}
    >
      <header className="flex h-11 shrink-0 items-center gap-3 px-4 text-[13px]">
        <h2 className="min-w-0 truncate font-medium">{title}</h2>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{branch}</span>
        </span>
      </header>
      <Conversation
        className="min-h-0 flex-1"
        contentClassName="mx-auto w-full max-w-2xl gap-7 px-4 pt-3 pb-8"
      >
        <FirstTurn />
        {turns.map((turn) => (
          <article key={turn.id} className="flex flex-col gap-4">
            <UserMessage>{turn.text}</UserMessage>
            {turn.state === "working" ? (
              <Working since={turn.startedAt}>Working</Working>
            ) : (
              <Markdown>
                {turn.state === "stopped"
                  ? "Stopped before it answered."
                  : "This answer is a sample. Connect the block to your agent to get a real one."}
              </Markdown>
            )}
          </article>
        ))}
      </Conversation>
      <div className="mx-auto w-full max-w-2xl shrink-0 px-4 pb-4">
        <Queue
          messages={queued}
          onRemove={({ id }) => drop(id)}
          onEdit={(message) => {
            drop(message.id);
            setText(message.text);
          }}
        />
        <Composer
          running={working !== undefined}
          value={text}
          onValueChange={setText}
          sendable={text.trim() !== "" || attachments.length > 0}
          onSend={() => {
            send(text);
            setText("");
            release(attachments);
            setAttachments([]);
          }}
          onQueue={(message) => {
            setQueued((was) => [...was, { id: `${Date.now()}`, text: message }]);
            setText("");
          }}
          onStop={() => finish("stopped")}
          onFiles={attach}
          placeholder="Ask for a change"
          attachments={
            attachments.length === 0 ? null : (
              <Attachments
                attachments={attachments}
                onRemove={(removed) => {
                  release([removed]);
                  setAttachments((was) => was.filter((each) => each.id !== removed.id));
                }}
              />
            )
          }
          start={
            <>
              <input
                ref={files}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  attach([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
              <ComposerButton
                aria-label="Add files"
                title="Add files"
                onClick={() => files.current?.click()}
              >
                <PlusIcon />
              </ComposerButton>
              <AccessPicker value={access} onValueChange={setAccess} />
            </>
          }
          end={
            <>
              <ContextMeter used={31_400} limit={200_000} />
              <ModelPicker providers={providers} value={model} onValueChange={setModel} />
            </>
          }
        />
      </div>
    </section>
  );
}
