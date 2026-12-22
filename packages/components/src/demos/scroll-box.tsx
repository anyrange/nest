import { ScrollBox } from "@/components/nestcn/scroll-box";

const Lines = ({ count }: { readonly count: number }) => (
  <ScrollBox className="max-h-40 rounded-xl bg-muted px-3.5 py-2.5 font-mono text-xs leading-5">
    {Array.from({ length: count }, (_, index) => (
      <div key={index}>src/Workspace.ts:{120 + index * 7}</div>
    ))}
  </ScrollBox>
);

const Long = () => <Lines count={24} />;
const Short = () => <Lines count={4} />;

export default { "More than fits": Long, "All of it fits": Short };
