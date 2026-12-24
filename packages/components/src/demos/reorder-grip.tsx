import { useState } from "react";

import { ReorderGrip } from "@/components/nestcn/reorder-grip";
import { useReorder } from "@/hooks/use-reorder";
import { cn } from "@/lib/utils";

function List() {
  const [saved, setSaved] = useState<ReadonlyArray<string>>(["Plan", "Build", "Review"]);
  const { items, list, isHeld, gripProps, said } = useReorder<string, HTMLOListElement>({
    items: saved,
    idOf: (item) => item,
    nameOf: (item) => item,
    onReorder: setSaved,
  });
  return (
    <>
      <ol ref={list} className="flex flex-col gap-1 text-[13px]">
        {items.map((item, index) => (
          <li
            key={item}
            className={cn(
              "flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-1",
              isHeld(item) && "relative z-10 border-ring shadow-md",
            )}
          >
            <ReorderGrip {...gripProps(index)} />
            {item}
          </li>
        ))}
      </ol>
      <span role="status" className="sr-only">
        {said}
      </span>
    </>
  );
}

export default { "Drag, or use the arrow keys": List };
