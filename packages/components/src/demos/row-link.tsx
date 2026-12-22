import { useState } from "react";

import { RowLink } from "@/components/nestcn/row-link";

const row =
  "block w-full rounded-lg px-2 py-1.5 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70";

function Rows() {
  const [opened, setOpened] = useState("nothing yet");
  return (
    <div className="flex flex-col">
      <RowLink href="/components/thread-list/" onPress={() => setOpened("a link")} className={row}>
        With an address
      </RowLink>
      <RowLink onPress={() => setOpened("a button")} className={row}>
        Without one
      </RowLink>
      <p className="px-2 pt-2 text-xs text-muted-foreground">Opened in place: {opened}</p>
    </div>
  );
}

export default { "A link and a button": Rows };
