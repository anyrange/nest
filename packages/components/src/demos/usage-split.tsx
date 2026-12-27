import { UsageSplit } from "@/components/nestcn/usage-split";
import { formatTokens } from "@/lib/agent-format";

const Tokens = () => (
  <UsageSplit
    format={formatTokens}
    parts={[
      { id: "input", label: "Input", value: 16_000_000 },
      { id: "read", label: "Cache read", value: 879_000_000 },
      { id: "write", label: "Cache write", value: 29_000_000 },
      { id: "thinking", label: "Thinking", value: 2_410_000 },
      { id: "output", label: "Other output", value: 4_470_000 },
    ]}
  />
);

export default { "Tokens by type": Tokens };
