import { useState } from "react";

import { Composer } from "@/components/nestcn/composer";
import { Queue } from "@/components/nestcn/queue";

const start = [
  { id: "1", text: "Then write the changeset, a patch" },
  { id: "2", text: "Open a pull request and watch it until the checks are green" },
  { id: "3", text: "Tell the thread that asked for this" },
  { id: "4", text: "Remove the worktree" },
];

function Waiting() {
  const [messages, setMessages] = useState(start);
  const [text, setText] = useState("");
  const drop = (id: string) => setMessages((was) => was.filter((each) => each.id !== id));
  return (
    <div>
      <Queue
        messages={messages}
        onRemove={({ id }) => drop(id)}
        onSendNow={({ id }) => drop(id)}
        onEdit={(message) => {
          drop(message.id);
          setText(message.text);
        }}
      />
      <Composer
        running
        value={text}
        onValueChange={setText}
        onStop={() => {}}
        onSend={() => setText("")}
        onQueue={(queued) => {
          setMessages((was) => [...was, { id: `${Date.now()}`, text: queued }]);
          setText("");
        }}
      />
    </div>
  );
}

export default { "Over a composer": Waiting };
