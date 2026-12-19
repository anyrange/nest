// Where a message is written: the text (with @-mentions of the project's files and pasted or
// dropped files), and what it is sent with: the model and effort from Nest's catalog, the access
// (the rows a harness cannot hold are off), plan mode and child threads. While a run works, Enter
// steers it, ⌘Enter queues the message after it, and Esc stops the turn.
import {
  ArrowUp,
  AtSign,
  FileText,
  MessagesSquare,
  Hand,
  ListChecks,
  Lock,
  Paperclip,
  Plus,
  ShieldCheck,
  Square,
  Unlock,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import type { AccessMode } from "../../shared/api.ts";
import { useAttachmentOpener } from "./Attachments.tsx";
import { api } from "./lib/api.ts";
import type { Attachment, SendSettings } from "./lib/api.ts";
import { openTarget } from "./lib/attachments.ts";
import type { OpenTarget } from "./lib/attachments.ts";
import { ago, findModel, startingModel } from "./lib/model.ts";
import { THREAD_DRAG, threadFile } from "./lib/mention.ts";
import { load, save } from "./lib/persist.ts";
import { fail, useStore } from "./lib/store.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { hasMod, MenuButton, mod } from "./ui.tsx";
import type { MenuEntry } from "./ui.tsx";

export interface ComposerSettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly access: AccessMode;
  readonly plan: boolean;
  readonly delegate: boolean;
}

const ACCESS: ReadonlyArray<{
  readonly id: AccessMode;
  readonly label: string;
  readonly detail: string;
  readonly level: string;
  readonly permissions: string;
}> = [
  {
    id: "read",
    label: "Read only",
    detail: "Reads and searches; changes nothing",
    level: "read",
    permissions: "auto",
  },
  {
    id: "ask",
    label: "Ask first",
    detail: "Asks before each edit or command",
    level: "workspace",
    permissions: "ask",
  },
  {
    id: "auto",
    label: "Edit workspace",
    detail: "Edits and runs commands in its workspace",
    level: "workspace",
    permissions: "auto",
  },
  {
    id: "full",
    label: "Full access",
    detail: "Everything you may do, network included",
    level: "full",
    permissions: "auto",
  },
];

const AccessIcon = ({ mode }: { readonly mode: AccessMode }) => {
  switch (mode) {
    case "read":
      return <Lock size={14} />;
    case "ask":
      return <Hand size={14} />;
    case "auto":
      return <ShieldCheck size={14} />;
    case "full":
      return <Unlock size={14} />;
  }
};

interface Pending {
  readonly key: string;
  readonly name: string;
  readonly kind: "image" | "file" | "thread";
  readonly preview?: string;
  readonly meta?: Attachment;
  readonly failed?: boolean;
}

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
}: {
  /**
   * A new thread's choices, under the box: where it works on the left, its branch on the
   * right. A thread that exists keeps both, so it shows none; the access is in the box.
   */
  readonly under?: ReactNode;
  /** The branch it works on (a picker, or its name), on the right under the box. */
  readonly branch?: ReactNode;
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
  const [text, setText] = useState(() => load(`draft.${draftKey}`, ""));
  const [pending, setPending] = useState<ReadonlyArray<Pending>>([]);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [mention, setMention] = useState<{ query: string; start: number } | undefined>();
  const [hits, setHits] = useState<ReadonlyArray<string>>([]);
  const threads = useStore((state) => state.threads);
  const area = useRef<HTMLTextAreaElement>(null);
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
  // The prompt grows with what is written, up to 260px, then scrolls.
  useLayoutEffect(() => {
    const element = area.current;
    if (element === null) {
      return;
    }
    element.style.height = "0px";
    element.style.height = `${Math.min(260, element.scrollHeight)}px`;
  }, [text]);
  useEffect(() => {
    if (autoFocus === true) {
      area.current?.focus();
    }
  }, [autoFocus, draftKey]);

  // @-mentions: the project's files, as git lists them.
  useEffect(() => {
    if (mention === undefined || project === undefined) {
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void api
        .files(project, mention.query, root)
        .then((found) => {
          if (live) {
            setHits(found.files.slice(0, 12));
          }
        })
        .catch(() => {});
    }, 60);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [mention, project, root]);

  // @-mentions of threads: another thread's transcript goes with the message as a file.
  const query = mention?.query.toLowerCase() ?? "";
  const threadHits =
    mention === undefined
      ? []
      : threads
          .filter(
            (each) =>
              `thread.${each.id}` !== draftKey &&
              (query === "" || each.title.toLowerCase().includes(query)),
          )
          .slice(0, query === "" ? 4 : 6);
  const mentions: ReadonlyArray<
    { kind: "file"; path: string } | { kind: "thread"; thread: (typeof threads)[number] }
  > =
    mention === undefined
      ? []
      : [
          ...hits.map((path) => ({ kind: "file" as const, path })),
          ...threadHits.map((thread) => ({ kind: "thread" as const, thread })),
        ];

  const model = findModel(catalog, settings.model);
  const entry = catalog?.find((each) => each.name === model?.harness);
  const holds = (mode: AccessMode) => {
    const row = ACCESS.find((each) => each.id === mode);
    const held = entry?.access.filter(
      (each) => each.level === row?.level && each.permissions === row?.permissions,
    );
    return held === undefined || held.length === 0 || held.some((each) => each.held);
  };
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

  const { open: openAttachment, element: viewer } = useAttachmentOpener();
  // What a chip opens: an image from its preview at once, any other file once it is uploaded.
  const openable = pending.flatMap((each): ReadonlyArray<{ key: string; target: OpenTarget }> => {
    if (each.kind === "image" && each.preview !== undefined) {
      return [{ key: each.key, target: { kind: "image", name: each.name, src: each.preview } }];
    }
    if (each.kind === "file" && each.meta !== undefined) {
      const target = openTarget({ ...each.meta, name: each.name }, api.attachmentUrl);
      return [{ key: each.key, target }];
    }
    return [];
  });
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

  const submit = async (how: "send" | "queue") => {
    if (!canSend) {
      return;
    }
    const message = text.trim();
    setSending(true);
    try {
      if (running && how === "queue" && onQueue !== undefined) {
        onQueue(message, attachments, sendSettings);
        clear();
      } else if (running && onSteer !== undefined) {
        if (await onSteer(message, attachments)) {
          clear();
        }
      } else {
        // Gone from the box at once, as in T3; back in it if the send fails.
        const kept = pending;
        clear();
        if (!(await onSend(message, attachments, sendSettings))) {
          setText((now) => (now === "" ? message : now));
          setPending((now) => (now.length === 0 ? kept : now));
        }
      }
    } finally {
      setSending(false);
    }
  };

  /** Another thread, as its transcript in a file that goes with the message. */
  const attachThread = (id: string) => {
    const thread = threads.find((each) => each.id === id);
    if (thread === undefined || `thread.${id}` === draftKey) {
      return;
    }
    if (pending.some((each) => each.kind === "thread" && each.name === thread.title)) {
      return;
    }
    void threadFile(thread.id, thread.title)
      .then((file) => upload([file], thread.title))
      .catch(fail);
  };

  const pickMention = (picked: (typeof mentions)[number] | undefined) => {
    if (mention === undefined || picked === undefined) {
      return;
    }
    const before = text.slice(0, mention.start);
    const after = text.slice(mention.start + 1 + mention.query.length);
    if (picked.kind === "thread") {
      setText(`${before}${after}`);
      setMention(undefined);
      attachThread(picked.thread.id);
      return;
    }
    const path = picked.path;
    const next = `${before}@${path} ${after}`;
    setText(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      const caret = before.length + path.length + 2;
      area.current?.setSelectionRange(caret, caret);
      area.current?.focus();
    });
  };

  const [mentionIndex, setMentionIndex] = useState(0);
  const [indexFor, setIndexFor] = useState(mention?.query);
  if (indexFor !== mention?.query) {
    setIndexFor(mention?.query);
    setMentionIndex(0);
  }

  const accessEntries = (): ReadonlyArray<MenuEntry> =>
    ACCESS.map((each) => ({
      key: each.id,
      label: each.label,
      detail: holds(each.id)
        ? each.detail
        : `${model?.harnessLabel ?? "This harness"} cannot hold this`,
      checked: settings.access === each.id,
      disabled: !holds(each.id),
      onSelect: () => onSettings({ access: each.id }),
    }));

  return (
    <>
      <div
        className={`composer${dragging ? " dragging" : ""}`}
        onDragOver={(event) => {
          const { types } = event.dataTransfer;
          if (types.includes("Files") || types.includes(THREAD_DRAG)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const thread = event.dataTransfer.getData(THREAD_DRAG);
          if (thread !== "") {
            attachThread(thread);
          } else {
            void upload([...event.dataTransfer.files]);
          }
        }}
      >
        {mentions.length > 0 ? (
          <div className="menu static mention-menu" role="listbox">
            {mentions.map((each, index) => (
              <Fragment key={each.kind === "file" ? each.path : each.thread.id}>
                {index === 0 && each.kind === "file" ? (
                  <div className="menu-label">Files</div>
                ) : null}
                {each.kind === "thread" && mentions[index - 1]?.kind !== "thread" ? (
                  <div className="menu-label">Threads</div>
                ) : null}
                <button
                  type="button"
                  className="menu-item"
                  data-active={index === mentionIndex}
                  onMouseEnter={() => setMentionIndex(index)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pickMention(each);
                  }}
                >
                  {each.kind === "file" ? <FileText size={13} /> : <MessagesSquare size={13} />}
                  <span className="text">
                    {each.kind === "file"
                      ? each.path.slice(each.path.lastIndexOf("/") + 1)
                      : each.thread.title}
                  </span>
                  <span className="sub">
                    {each.kind === "file"
                      ? each.path.includes("/")
                        ? each.path.slice(0, each.path.lastIndexOf("/"))
                        : ""
                      : ago(each.thread.updatedAt)}
                  </span>
                </button>
              </Fragment>
            ))}
          </div>
        ) : null}
        {pending.length > 0 ? (
          <div className="composer-attachments">
            {pending.map((each) => (
              <span
                key={each.key}
                className="file-chip"
                style={each.failed === true ? { color: "var(--remove)" } : undefined}
              >
                {(() => {
                  const content = (
                    <>
                      {each.kind === "thread" ? (
                        <MessagesSquare size={12} />
                      ) : each.preview === undefined ? (
                        <Paperclip size={12} />
                      ) : (
                        <img src={each.preview} alt="" />
                      )}
                      {each.name}
                    </>
                  );
                  const at = openable.findIndex((other) => other.key === each.key);
                  return at === -1 ? (
                    content
                  ) : (
                    <button
                      type="button"
                      className="chip-open"
                      title={`Open ${each.name}`}
                      onClick={() =>
                        openAttachment(
                          openable.map((other) => other.target),
                          at,
                        )
                      }
                    >
                      {content}
                    </button>
                  );
                })()}
                {each.meta === undefined && each.failed !== true ? (
                  <span className="spinner" style={{ width: 10, height: 10 }} />
                ) : null}
                <button
                  type="button"
                  className="icon-button"
                  style={{ width: 18, height: 18 }}
                  title="Remove"
                  onClick={() => setPending((was) => was.filter((other) => other.key !== each.key))}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {viewer}
        <textarea
          ref={area}
          rows={1}
          value={text}
          placeholder={running ? `Steer it, or ${mod}↵ to queue a follow-up` : placeholder}
          onChange={(event) => {
            const value = event.target.value;
            setText(value);
            const caret = event.target.selectionStart;
            const match = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
            setMention(
              match === null
                ? undefined
                : { query: match[2] ?? "", start: caret - (match[2]?.length ?? 0) - 1 },
            );
          }}
          onPaste={(event) => {
            const files = [...event.clipboardData.files];
            if (files.length > 0) {
              event.preventDefault();
              void upload(files);
            }
          }}
          onKeyDown={(event) => {
            if (mentions.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setMentionIndex((index) => (index + 1) % mentions.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setMentionIndex((index) => (index - 1 + mentions.length) % mentions.length);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                pickMention(mentions[mentionIndex]);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMention(undefined);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(hasMod(event) ? "queue" : "send");
            } else if (event.key === "Escape" && running && onStop !== undefined) {
              event.preventDefault();
              onStop();
            }
          }}
        />
        <div className="composer-bar">
          <div className="bar-start">
            <MenuButton
              className="icon-button composer-plus"
              title="Add files or mentions"
              label={<Plus size={17} />}
              entries={() => [
                {
                  key: "files",
                  label: "Attach files",
                  icon: <Paperclip size={14} />,
                  onSelect: () => fileInput.current?.click(),
                },
                {
                  key: "mention",
                  label: "Mention a file or thread",
                  icon: <AtSign size={14} />,
                  sub: "@",
                  onSelect: () => {
                    const at = area.current?.selectionStart ?? text.length;
                    const next = `${text.slice(0, at)}${at > 0 && !/\s$/.test(text.slice(0, at)) ? " " : ""}@${text.slice(at)}`;
                    setText(next);
                    setMention({ query: "", start: next.indexOf("@", at) });
                    requestAnimationFrame(() => area.current?.focus());
                  },
                },
              ]}
            />
            <MenuButton
              className={`picker access-picker access-${settings.access}`}
              title="Access"
              width={260}
              label={
                <>
                  <AccessIcon mode={settings.access} />
                  <span className="label">
                    {ACCESS.find((each) => each.id === settings.access)?.label}
                  </span>
                </>
              }
              entries={accessEntries}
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
          </div>
          <div className="bar-end">
            {planAvailable ? (
              <button
                type="button"
                className="icon-button"
                aria-pressed={settings.plan}
                title={settings.plan ? "Plan mode: it plans and changes nothing" : "Plan first"}
                onClick={() => onSettings({ plan: !settings.plan })}
              >
                <ListChecks size={15} />
              </button>
            ) : null}
            <ModelPicker
              model={settings.model}
              effort={settings.effort}
              onPick={(chosen, effort) => onSettings({ model: chosen, effort })}
            />
            {running && text.trim() === "" && onStop !== undefined ? (
              <button type="button" className="send stop" title="Stop (Esc)" onClick={onStop}>
                <Square size={11} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="send"
                title={running ? "Steer (↵)" : "Send (↵)"}
                disabled={!canSend}
                onClick={() => void submit("send")}
              >
                <ArrowUp size={16} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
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
