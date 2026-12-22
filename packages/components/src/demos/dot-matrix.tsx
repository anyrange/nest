import { DotMatrix } from "@/components/nestcn/dot-matrix";
import type { DotMatrixMotion } from "@/components/nestcn/dot-matrix";
import { Shimmer } from "@/components/nestcn/working";

import { useStep } from "./use-step";

const motions: ReadonlyArray<readonly [DotMatrixMotion, string]> = [
  ["thinking", "Thinking"],
  ["searching", "Searching"],
  ["reading", "Reading"],
  ["writing", "Writing"],
  ["running", "Running"],
  ["waiting", "Waiting"],
];

const All = () => (
  <ul className="grid grid-cols-3 gap-x-4 gap-y-6 text-[13px]">
    {motions.map(([motion, label]) => (
      <li key={motion} className="flex flex-col items-center gap-2.5">
        <DotMatrix motion={motion} className="size-10" />
        {label}
      </li>
    ))}
  </ul>
);

function Line() {
  const [motion, label] = motions[useStep(motions.length, 2600)] ?? ["thinking", "Thinking"];
  return (
    <span className="flex items-center gap-2.5 text-sm">
      <DotMatrix motion={motion} />
      <Shimmer>{label}</Shimmer>
    </span>
  );
}

export default { "A motion for each kind of work": All, "In a line of text": Line };
