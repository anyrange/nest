import { useState } from "react";

import { ProviderForm } from "@/components/nestcn/provider-form";
import type { ProviderFormValue } from "@/components/nestcn/provider-form";

function Form() {
  const [value, setValue] = useState<ProviderFormValue>({
    label: "Pi, work",
    args: ["--profile", "my work"],
  });
  return (
    <ProviderForm
      className="max-w-xl"
      fields={["command", "args", "home"]}
      value={value}
      onSave={(changes) =>
        setValue((was) =>
          Object.fromEntries(
            Object.entries({ ...was, ...changes }).filter(([, setting]) => setting !== null),
          ),
        )
      }
    />
  );
}

export default { "Saved once something changed": Form };
