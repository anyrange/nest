import { useState } from "react";

import { Attachments } from "@/components/nestcn/attachments";
import type { Attachment } from "@/components/nestcn/attachments";

import { chart, graph } from "./pictures";

const all: ReadonlyArray<Attachment> = [
  { id: "1", kind: "image", name: "branches.png", url: graph },
  { id: "2", kind: "image", name: "timings.png", url: chart },
  { id: "3", kind: "file", name: "trace.log", detail: "84 KB" },
  { id: "4", kind: "thread", name: "Fix worktree branch names" },
  { id: "5", kind: "file", name: "core-dump.bin", status: "uploading" },
  { id: "6", kind: "file", name: "recording.mov", status: "failed" },
];

function Editable() {
  const [attachments, setAttachments] = useState(all);
  return (
    <Attachments
      attachments={attachments}
      onRemove={({ id }) => setAttachments((was) => was.filter((each) => each.id !== id))}
    />
  );
}

const Sent = () => <Attachments attachments={all.slice(0, 4)} className="justify-end" />;

export default { "In the composer": Editable, "Over a sent message": Sent };
