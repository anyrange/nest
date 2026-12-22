import { ContextBar } from "@/components/nestcn/context-bar";
import type { ContextSource } from "@/components/nestcn/context-bar";

const sources: ReadonlyArray<ContextSource> = [
  { id: "system", name: "System", tokens: 10_300, pinned: true },
  { id: "tools", name: "Tools", tokens: 19_200 },
  { id: "spec", name: "spec.md", tokens: 12_800, pinned: true },
  { id: "chat", name: "Messages", tokens: 34_500 },
  { id: "files", name: "Files", tokens: 35_200 },
];

const Reading = () => (
  <ContextBar
    sources={sources}
    limit={200_000}
    compactAt={160_000}
    reading="files"
    className="w-full max-w-2xl"
  />
);

export default { "Reading files": Reading };
