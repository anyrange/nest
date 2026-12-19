// Opening an attachment: an image in the window's viewer (a dimmed overlay with its name, its
// place among the message's images, arrows and a close button), anything else outside Perch.
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { stepImage } from "./lib/attachments.ts";
import type { OpenTarget } from "./lib/attachments.ts";
import { fail } from "./lib/store.ts";

type ImageTarget = Extract<OpenTarget, { kind: "image" }>;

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

/** The viewer over the window: `images` from one message, starting at `start`. */
const ImageViewer = ({
  images,
  start,
  onClose,
}: {
  readonly images: ReadonlyArray<ImageTarget>;
  readonly start: number;
  readonly onClose: () => void;
}) => {
  const [index, setIndex] = useState(start);
  const count = images.length;
  const image = images[index];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        setIndex((was) => stepImage(was, event.key === "ArrowLeft" ? -1 : 1, count));
      }
    };
    // Capturing, so the transcript's and the composer's own keys do not see these.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [count, onClose]);

  if (image === undefined) {
    return null;
  }
  return createPortal(
    <div
      className="image-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="image-viewer-top">
        <span className="image-viewer-name">
          {image.name}
          {count > 1 ? ` (${index + 1}/${count})` : null}
        </span>
        <button type="button" className="image-viewer-button" title="Close" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      {count > 1 ? (
        <button
          type="button"
          className="image-viewer-button image-viewer-step previous"
          title="Previous image"
          onClick={() => setIndex((was) => stepImage(was, -1, count))}
        >
          <ChevronLeft size={18} />
        </button>
      ) : null}
      <img className="image-viewer-image" src={image.src} alt={image.name} />
      {count > 1 ? (
        <button
          type="button"
          className="image-viewer-button image-viewer-step next"
          title="Next image"
          onClick={() => setIndex((was) => stepImage(was, 1, count))}
        >
          <ChevronRight size={18} />
        </button>
      ) : null}
    </div>,
    document.body,
  );
};

/**
 * Opening a message's attachments: `open(targets, index)` shows an image in the viewer, with the
 * other images among `targets` beside it, and opens anything else outside. Render `element`.
 */
export const useAttachmentOpener = () => {
  const [viewing, setViewing] = useState<
    { readonly images: ReadonlyArray<ImageTarget>; readonly start: number } | undefined
  >();
  const open = (targets: ReadonlyArray<OpenTarget>, index: number) => {
    const target = targets[index];
    if (target === undefined) {
      return;
    }
    if (target.kind !== "image") {
      openOutside(target).catch(fail);
      return;
    }
    const images = targets.filter((each): each is ImageTarget => each.kind === "image");
    setViewing({ images, start: images.indexOf(target) });
  };
  const element =
    viewing === undefined ? null : (
      <ImageViewer
        images={viewing.images}
        start={viewing.start}
        onClose={() => setViewing(undefined)}
      />
    );
  return { open, element };
};
