import { useState } from "react";

import { EffortSlider } from "@/components/nestcn/effort";

const levels = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

function Slider() {
  const [value, setValue] = useState("high");
  return (
    <EffortSlider levels={levels} value={value} onValueChange={setValue} className="max-w-56" />
  );
}

export default { Slider };
