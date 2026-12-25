import {
  FileTextIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  PlusIcon,
  SlashIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AccessPicker } from "@/components/nestcn/access-picker";
import type { Access } from "@/components/nestcn/access-picker";
import { Attachments } from "@/components/nestcn/attachments";
import type { Attachment } from "@/components/nestcn/attachments";
import { Composer, ComposerButton } from "@/components/nestcn/composer";
import type { ComposerSuggestion, ComposerTrigger } from "@/components/nestcn/composer";
import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick } from "@/components/nestcn/model-picker";

import { catalog } from "./catalog";
import { graph } from "./pictures";

const mentions: ReadonlyArray<ComposerSuggestion> = [
  ...["Workspace.ts", "Worktree.ts", "Git.ts", "Store.ts", "Timeline.ts"].map((name) => ({
    id: name,
    label: name,
    detail: "packages/core/src",
    insert: `@packages/core/src/${name}`,
    icon: <FileTextIcon />,
    group: "Files",
  })),
  {
    id: "t1",
    label: "Check Windows paths",
    detail: "2h",
    insert: "@“Check Windows paths”",
    icon: <MessagesSquareIcon />,
    group: "Threads",
  },
];

const commands: ReadonlyArray<ComposerSuggestion> = [
  {
    id: "review",
    label: "/review",
    detail: "Read the diff and report what is wrong",
    insert: "/review",
  },
  {
    id: "compact",
    label: "/compact",
    detail: "Sum up the context to make room",
    insert: "/compact",
  },
  { id: "plan", label: "/plan", detail: "Write a plan first and change nothing", insert: "/plan" },
].map((command) => ({ ...command, icon: <SlashIcon /> }));

const matching = (list: ReadonlyArray<ComposerSuggestion>) => (query: string) =>
  list.filter((each) => each.label.toLowerCase().includes(query.toLowerCase()));

const triggers: ReadonlyArray<ComposerTrigger> = [
  { character: "@", search: matching(mentions) },
  { character: "/", atStart: true, search: matching(commands) },
];

/** Gives back the memory of pictures no longer shown. */
const release = (gone: ReadonlyArray<Attachment>) => {
  for (const { url } of gone) {
    if (url !== undefined) {
      URL.revokeObjectURL(url);
    }
  }
};

function Full() {
  const [text, setText] = useState("");
  const [plan, setPlan] = useState(false);
  const [access, setAccess] = useState<Access>("workspace");
  const [model, setModel] = useState<ModelPick>({
    model: "claude/claude-opus-5-6",
    effort: "high",
  });
  const [attachments, setAttachments] = useState<ReadonlyArray<Attachment>>([
    { id: "1", kind: "image", name: "branches.png", url: graph },
    { id: "2", kind: "file", name: "trace.log", detail: "84 KB" },
  ]);
  const added = useRef(attachments.length);
  const attach = (files: ReadonlyArray<File>) => {
    const next = files.map((file) => ({
      id: `${++added.current}`,
      kind: file.type.startsWith("image/") ? ("image" as const) : ("file" as const),
      name: file.name,
      url: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    }));
    setAttachments((was) => [...was, ...next]);
  };
  const attached = useRef(attachments);
  useEffect(() => {
    attached.current = attachments;
  }, [attachments]);
  useEffect(() => () => release(attached.current), []);
  return (
    <Composer
      value={text}
      onValueChange={setText}
      onSend={() => {
        setText("");
        release(attachments);
        setAttachments([]);
      }}
      onFiles={attach}
      sendable={text.trim() !== "" || attachments.length > 0}
      triggers={triggers}
      placeholder="Ask for something, @ a file, or / a command"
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
          <ComposerButton aria-label="Add files" title="Add files">
            <PlusIcon />
          </ComposerButton>
          <AccessPicker value={access} onValueChange={setAccess} />
        </>
      }
      end={
        <>
          <ComposerButton
            aria-pressed={plan}
            aria-label="Plan first"
            title="Plan first"
            onClick={() => setPlan((was) => !was)}
          >
            <ListChecksIcon />
          </ComposerButton>
          <ModelPicker providers={catalog} value={model} onValueChange={setModel} />
        </>
      }
    />
  );
}

function Running() {
  const [text, setText] = useState("");
  return (
    <Composer
      running
      value={text}
      onValueChange={setText}
      onSend={() => setText("")}
      onStop={() => {}}
    />
  );
}

export default { "With everything on it": Full, "While a run works": Running };
