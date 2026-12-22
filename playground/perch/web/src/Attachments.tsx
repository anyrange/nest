// A message's attachments: nestcn's strip shows them and opens the pictures; anything else opens
// outside Perch.
import { Attachments as Strip } from "@/components/nestcn/attachments";
import type { Attachment } from "@/components/nestcn/attachments";

import type { OpenTarget } from "./lib/attachments.ts";
import { fail } from "./lib/store.ts";

/** Opens a target that is not an image: in the system's app on the desktop, in a tab in a browser. */
const openOutside = async (target: Exclude<OpenTarget, { kind: "image" }>): Promise<void> => {
  const bridge = window.perch;
  if (target.kind === "path") {
    if (bridge === undefined) {
      throw new Error(`Only the desktop app can open ${target.path}.`);
    }
    await bridge.openPath(target.path);
    return;
  }
  // The backend's addresses are relative to the page; the main process needs all of it.
  const url = new URL(target.url, window.location.href).href;
  if (bridge === undefined) {
    window.open(url, "_blank", "noopener");
  } else if (target.kind === "link") {
    await bridge.openExternal(url);
  } else {
    await bridge.openFile(url, target.name);
  }
};

export interface Attached extends Attachment {
  /** What opening it does; nothing while it uploads. */
  readonly target?: OpenTarget | undefined;
}

/** An attachment as the strip shows it, from what opening it does. */
export const attachedOf = (id: string, target: OpenTarget): Attached => ({
  id,
  name: target.name,
  kind: target.kind === "image" ? "image" : "file",
  url: target.kind === "image" ? target.src : undefined,
  target,
});

export const Attachments = ({
  attached,
  onRemove,
  className,
}: {
  readonly attached: ReadonlyArray<Attached>;
  readonly onRemove?: ((id: string) => void) | undefined;
  readonly className?: string | undefined;
}) =>
  attached.length === 0 ? null : (
    <Strip
      attachments={attached}
      className={className}
      onRemove={onRemove === undefined ? undefined : ({ id }) => onRemove(id)}
      onOpen={({ id }) => {
        const target = attached.find((each) => each.id === id)?.target;
        if (target !== undefined && target.kind !== "image") {
          openOutside(target).catch(fail);
        }
      }}
    />
  );
