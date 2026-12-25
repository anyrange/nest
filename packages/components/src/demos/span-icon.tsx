import { SpanIcon, spanKindLabel } from "@/components/nestcn/span-icon";

const kinds = ["run", "model", "tool", "step", "wait", "other"] as const;

const Kinds = () => (
  <ul className="flex flex-wrap gap-x-6 gap-y-2 text-[13px]">
    {kinds.map((kind) => (
      <li key={kind} className="flex items-center gap-2">
        <SpanIcon kind={kind} aria-hidden />
        {spanKindLabel(kind)}
      </li>
    ))}
  </ul>
);

export default { "Every kind": Kinds };
