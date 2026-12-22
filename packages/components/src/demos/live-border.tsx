import { useState } from "react";

import { Composer } from "@/components/nestcn/composer";
import { LiveBorder } from "@/components/nestcn/live-border";

function Around() {
  const [text, setText] = useState("");
  const [running, setRunning] = useState(true);
  return (
    <LiveBorder active={running}>
      <Composer
        running={running}
        value={text}
        onValueChange={setText}
        onStop={() => setRunning(false)}
        onSend={() => {
          setText("");
          setRunning(true);
        }}
      />
    </LiveBorder>
  );
}

export default { "Around a composer, until it is stopped": Around };
