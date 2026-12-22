// Where a message is written: nestcn's composer with what Perch sends it with: the model and effort
// from Nest's catalog, the access (the levels a harness cannot hold are off), plan mode, and
// `@` for the project's files and the other threads.
import {
  AtSignIcon,
  FileTextIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  PaperclipIcon,
  PlusIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { AccessPicker } from "@/components/nestcn/access-picker";
import type { Access } from "@/components/nestcn/access-picker";
import { Composer as Box, ComposerButton } from "@/components/nestcn/composer";
import type {
  ComposerHandle,
  ComposerSuggestion,
  ComposerTrigger,
} from "@/components/nestcn/composer";
import { cn } from "@/lib/utils";

import type { AccessMode } from "../../shared/api.ts";
import { attachedOf, Attachments } from "./Attachments.tsx";
import type { Attached } from "./Attachments.tsx";
import { api } from "./lib/api.ts";
import type { Attachment, SendSettings } from "./lib/api.ts";
import { openTarget } from "./lib/attachments.ts";
import { ago, basename, dirname, findModel, startingModel } from "./lib/model.ts";
import { THREAD_DRAG, threadFile } from "./lib/mention.ts";
import { load, save } from "./lib/persist.ts";
import { fail, useStore } from "./lib/store.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { MenuButton, mod } from "./ui.tsx";

export interface ComposerSettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly access: AccessMode;
  readonly plan: boolean;
  readonly delegate: boolean;
}

/** Perch's word for each of the picker's levels, and what Nest calls it. */
const ACCESS: ReadonlyArray<{
  readonly id: Access;
  readonly mode: AccessMode;
  readonly level: string;
  readonly permissions: string;
}> = [
  { id: "read", mode: "read", level: "read", permissions: "auto" },
  { id: "ask", mode: "ask", level: "workspace", permissions: "ask" },
  { id: "workspace", mode: "auto", level: "workspace", permissions: "auto" },
  { id: "full", mode: "full", level: "full", permissions: "auto" },
];

interface Pending {
  readonly key: string;
  readonly name: string;
  readonly kind: "image" | "file" | "thread";
  readonly preview?: string;
  readonly meta?: Attachment;
  readonly failed?: boolean;
}

/** A file on its way as the strip shows it: a picture from its preview at once. */
const attachedOfPending = ({ key, name, kind, preview, meta, failed }: Pending): Attached => {
  const status = failed === true ? "failed" : meta === undefined ? "uploading" : "ready";
  if (preview !== undefined) {
    return { ...attachedOf(key, { kind: "image", name, src: preview }), status };
  }
  if (kind !== "file" || meta === undefined) {
    return { id: key, name, kind, status };
  }
  return { ...attachedOf(key, openTarget({ ...meta, name }, api.attachmentUrl)), status };
};

/** The settings a composer starts with, for `key` (a thread, or a new one). */
export const useComposerSettings = (key: string, from?: Partial<ComposerSettings>) => {
  const catalog = useStore((state) => state.catalog);
  const saved = useStore((state) => state.defaultModel);
  // Chosen here once the person changes a setting (or did before): until then a thread's own
  // model, known only once its timeline is read, wins over the last one used anywhere.
  const [chosen, setChosen] = useState(
    () => load<ComposerSettings | undefined>(`settings.${key}`, undefined) !== undefined,
  );
  const [settings, setSettings] = useState<ComposerSettings>(() => {
    const stored = load<ComposerSettings | undefined>(`settings.${key}`, undefined);
    const last = load<ComposerSettings | undefined>("settings.last", undefined);
    return stored ?? { access: "auto", plan: false, delegate: true, ...last, ...from };
  });
  // The model shown: a thread's own until the person picks one, and one the catalog does not list
  // (or none yet) becomes the starting one once the catalog is read.
  const fromKnown = from?.model !== undefined && findModel(catalog, from.model) !== undefined;
  const shown: ComposerSettings =
    catalog === undefined
      ? settings
      : !chosen && fromKnown
        ? { ...settings, model: from?.model, effort: from?.effort }
        : settings.model === undefined || findModel(catalog, settings.model) === undefined
          ? {
              ...settings,
              ...(fromKnown
                ? { model: from?.model, effort: from?.effort }
                : startingModel(catalog, saved)),
            }
          : settings;
  const update = (change: Partial<ComposerSettings>) => {
    setChosen(true);
    const next = { ...shown, ...change };
    setSettings(next);
    save(`settings.${key}`, next);
    save("settings.last", next);
  };
  return [shown, update] as const;
};

export const Composer = ({
  draftKey,
  settings,
  onSettings,
  project,
  root,
  running,
  placeholder,
  autoFocus,
  onSend,
  onSteer,
  onQueue,
  onStop,
  under,
  branch,
  meter,
}: {
  /**
   * A new thread's choices, under the box: where it works on the left, its branch on the
   * right. A thread that exists keeps both, so it shows none; the access is in the box.
   */
  readonly under?: ReactNode;
  /** The branch it works on (a picker, or its name), on the right under the box. */
  readonly branch?: ReactNode;
  /** How full the thread's context is, beside the model. */
  readonly meter?: ReactNode;
  readonly draftKey: string;
  readonly settings: ComposerSettings;
  readonly onSettings: (change: Partial<ComposerSettings>) => void;
  readonly project: string | undefined;
  readonly root: string | undefined;
  readonly running: boolean;
  readonly placeholder: string;
  readonly autoFocus?: boolean;
  readonly onSend: (
    text: string,
    attachments: ReadonlyArray<{ id: string }>,
    settings: SendSettings,
  ) => Promise<boolean>;
  readonly onSteer?: (text: string, attachments: ReadonlyArray<{ id: string }>) => Promise<boolean>;
  readonly onQueue?: (
    text: string,
    attachments: ReadonlyArray<{ id: string }>,
    settings: SendSettings,
  ) => void;
  readonly onStop?: () => void;
}) => {
  const catalog = useStore((state) => state.catalog);
  const threads = useStore((state) => state.threads);
  const [text, setText] = useState(() => load(`draft.${draftKey}`, ""));
  const [pending, setPending] = useState<ReadonlyArray<Pending>>([]);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const box = useRef<ComposerHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const [draftOf, setDraftOf] = useState(draftKey);
  if (draftOf !== draftKey) {
    setDraftOf(draftKey);
    setText(load(`draft.${draftKey}`, ""));
    setPending([]);
  }
  useEffect(() => {
    const timer = setTimeout(() => save(`draft.${draftKey}`, text === "" ? undefined : text), 200);
    return () => clearTimeout(timer);
  }, [text, draftKey]);
  useEffect(() => {
    if (autoFocus === true) {
      box.current?.focus();
    }
  }, [autoFocus, draftKey]);

  const model = findModel(catalog, settings.model);
  const entry = catalog?.find((each) => each.name === model?.harness);
  const unavailable: Partial<Record<Access, string>> = {};
  for (const { id, level, permissions } of ACCESS) {
    const rows = entry?.access.filter(
      (each) => each.level === level && each.permissions === permissions,
    );
    if (rows !== undefined && rows.length > 0 && !rows.some((each) => each.held)) {
      unavailable[id] = `${model?.harnessLabel ?? "This harness"} cannot hold this`;
    }
  }
  const planAvailable =
    model !== undefined &&
    (entry?.models
      .find((each) => `${entry.name}/${each.id}` === model.id)
      ?.options.some(
        (option) => option.role === "mode" && option.values.some((value) => value.id === "plan"),
      ) ??
      false);

  const upload = async (files: ReadonlyArray<File>, thread?: string) => {
    for (const file of files) {
      const key = `${file.name}-${file.size}-${Math.random()}`;
      const image = file.type.startsWith("image/");
      const preview = image ? URL.createObjectURL(file) : undefined;
      setPending((was) => [
        ...was,
        {
          key,
          name: thread ?? (file.name || "Pasted image"),
          kind: thread !== undefined ? "thread" : image ? "image" : "file",
          ...(preview === undefined ? {} : { preview }),
        },
      ]);
      try {
        const meta = await api.attach(file);
        setPending((was) => was.map((each) => (each.key === key ? { ...each, meta } : each)));
      } catch (error) {
        fail(error);
        setPending((was) =>
          was.map((each) => (each.key === key ? { ...each, failed: true } : each)),
        );
      }
    }
  };

  const ready = pending.every((each) => each.meta !== undefined || each.failed === true);
  const attachments = pending.flatMap((each) =>
    each.meta === undefined ? [] : [{ id: each.meta.id }],
  );
  const canSend = (text.trim() !== "" || attachments.length > 0) && ready && !sending;
  const sendSettings: SendSettings = {
    model: settings.model,
    effort: settings.effort,
    access: settings.access,
    plan: settings.plan && planAvailable,
    // A thread may always start others, as in T3; read-only runs cannot (api.ts).
    delegate: true,
  };

  const clear = () => {
    setText("");
    setPending([]);
    save(`draft.${draftKey}`, undefined);
  };

  const submit = async (message: string) => {
    setSending(true);
    try {
      if (running && onSteer !== undefined) {
        if (await onSteer(message, attachments)) {
          clear();
        }
        return;
      }
      // Gone from the box at once, as in T3; back in it if the send fails.
      const kept = pending;
      clear();
      if (!(await onSend(message, attachments, sendSettings))) {
        setText((now) => (now === "" ? message : now));
        setPending((now) => (now.length === 0 ? kept : now));
      }
    } finally {
      setSending(false);
    }
  };

  /** Another thread, as its transcript in a file that goes with the message. */
  const attachThread = (id: string) => {
    const thread = threads.find((each) => each.id === id);
    if (
      thread === undefined ||
      `thread.${id}` === draftKey ||
      pending.some((each) => each.kind === "thread" && each.name === thread.title)
    ) {
      return;
    }
    void threadFile(thread.id, thread.title)
      .then((file) => upload([file], thread.title))
      .catch(fail);
  };

  const mentions: ComposerTrigger = {
    character: "@",
    search: async (query) => {
      const wanted = query.toLowerCase();
      const files =
        project === undefined
          ? []
          : (await api.files(project, query, root).catch(() => ({ files: [] }))).files;
      return [
        ...files.slice(0, 12).map((path): ComposerSuggestion => ({
          id: `file:${path}`,
          label: basename(path),
          detail: dirname(path),
          icon: <FileTextIcon />,
          group: "Files",
          insert: `@${path}`,
        })),
        ...threads
          .filter(
            (each) => `thread.${each.id}` !== draftKey && each.title.toLowerCase().includes(wanted),
          )
          .slice(0, wanted === "" ? 4 : 6)
          .map((each): ComposerSuggestion => ({
            id: each.id,
            label: each.title,
            detail: ago(each.updatedAt),
            icon: <MessagesSquareIcon />,
            group: "Threads",
          })),
      ];
    },
    onPick: ({ id, insert }) => {
      if (insert === undefined) {
        attachThread(id);
      }
    },
  };

  return (
    <>
      <div
        onDragOver={(event) => {
          // Files are the box's own; a thread's row, dragged from the rail, is Perch's.
          if (event.dataTransfer.types.includes(THREAD_DRAG)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          setDragging(false);
          const thread = event.dataTransfer.getData(THREAD_DRAG);
          if (thread !== "") {
            event.preventDefault();
            attachThread(thread);
          }
        }}
      >
        <Box
          handle={box}
          value={text}
          onValueChange={setText}
          running={running}
          sendable={canSend}
          placeholder={running ? `Steer it, or ${mod}↵ to queue a follow-up` : placeholder}
          triggers={[mentions]}
          className={cn(
            "rounded-[18px] border-transparent bg-message shadow-[0_2px_8px_rgb(0_0_0/0.12)] focus-within:border-transparent focus-within:bg-[#242424] [&_textarea]:placeholder:text-(--ink-faint) [&_button[aria-label=Stop]]:bg-(--glass-hover) [&_button[aria-label=Stop]]:text-foreground",
            dragging && "border-live ring-3 ring-live/20",
          )}
          onSend={(message) => void submit(message)}
          onQueue={
            onQueue === undefined
              ? undefined
              : (message) => {
                  onQueue(message, attachments, sendSettings);
                  clear();
                }
          }
          onStop={onStop}
          onFiles={(files) => void upload(files)}
          attachments={
            pending.length === 0 ? undefined : (
              <Attachments
                attached={pending.map(attachedOfPending)}
                onRemove={(key) => setPending((was) => was.filter((each) => each.key !== key))}
              />
            )
          }
          start={
            <>
              <MenuButton
                className="icon-button"
                title="Add files or mentions"
                label={<PlusIcon size={17} />}
                entries={() => [
                  {
                    key: "files",
                    label: "Attach files",
                    icon: <PaperclipIcon size={14} />,
                    onSelect: () => fileInput.current?.click(),
                  },
                  {
                    key: "mention",
                    label: "Mention a file or thread",
                    icon: <AtSignIcon size={14} />,
                    sub: "@",
                    onSelect: () => box.current?.insert("@"),
                  },
                ]}
              />
              <AccessPicker
                value={ACCESS.find((each) => each.mode === settings.access)?.id ?? "workspace"}
                unavailable={unavailable}
                onValueChange={(access) => {
                  const mode = ACCESS.find((each) => each.id === access)?.mode;
                  if (mode !== undefined) {
                    onSettings({ access: mode });
                  }
                }}
              />
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  void upload([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
            </>
          }
          end={
            <>
              {meter}
              {planAvailable ? (
                <ComposerButton
                  aria-pressed={settings.plan}
                  title={settings.plan ? "Plan mode: it plans and changes nothing" : "Plan first"}
                  onClick={() => onSettings({ plan: !settings.plan })}
                >
                  <ListChecksIcon />
                </ComposerButton>
              ) : null}
              <ModelPicker
                model={settings.model}
                effort={settings.effort}
                onPick={(chosen, effort) => onSettings({ model: chosen, effort })}
              />
            </>
          }
        />
      </div>
      {under === undefined ? null : (
        <div className="composer-under">
          {under}
          <span className="grow" />
          {branch}
        </div>
      )}
    </>
  );
};
