import { useState } from "react";

import { AccessPicker } from "@/components/nestcn/access-picker";
import type { Access } from "@/components/nestcn/access-picker";

function Picker() {
  const [value, setValue] = useState<Access>("workspace");
  return <AccessPicker value={value} onValueChange={setValue} className="bg-secondary" />;
}

function Limited() {
  const [value, setValue] = useState<Access>("full");
  return (
    <AccessPicker
      value={value}
      onValueChange={setValue}
      unavailable={{ read: "Pi cannot be held to this.", ask: "Pi does not ask." }}
      className="bg-secondary"
    />
  );
}

export default { "Four levels": Picker, "What a harness cannot hold is off": Limited };
