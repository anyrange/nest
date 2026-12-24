import { useState } from "react";

import { AccentColor } from "@/components/nestcn/accent-color";
import { AccentIcon, ProviderIcon } from "@/components/nestcn/provider-icon";

function Accent() {
  const [color, setColor] = useState<string | undefined>("#7c3aed");
  return (
    <div className="flex items-center gap-3 text-[13px]">
      <AccentIcon color={color}>
        <ProviderIcon of="claude" />
      </AccentIcon>
      Claude, work
      <AccentColor value={color} onValueChange={setColor} label="Accent color of Claude, work" />
    </div>
  );
}

export default { "Two accounts of one provider told apart": Accent };
