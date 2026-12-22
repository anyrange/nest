"use client";

// What goes with a message: pictures as thumbnails, everything else by name. The same strip
// stands in the composer, where each can be removed, and over the message once it is sent.
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  MessagesSquareIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { WorkingDots } from "@/components/nest/working";
import { cn } from "@/lib/utils";

export interface Attachment {
  readonly id: string;
  readonly name: string;
  readonly kind: "image" | "file" | "thread";
  /** Where the picture is, or where a file opens. */
  readonly url?: string | undefined;
  readonly status?: "uploading" | "ready" | "failed" | undefined;
  /** What stands after its name: a size, a line range. */
  readonly detail?: string | undefined;
}

export function Attachments({
  attachments,
  onRemove,
  onOpen,
  className,
  ...props
}: Omit<ComponentProps<"ul">, "children"> & {
  attachments: ReadonlyArray<Attachment>;
  onRemove?: ((attachment: Attachment) => void) | undefined;
  /** Opens a file or a thread. Pictures open here, in a viewer, without it. */
  onOpen?: ((attachment: Attachment) => void) | undefined;
}) {
  const [viewing, setViewing] = useState<string>();
  const images = attachments.filter((each) => each.kind === "image" && each.url !== undefined);
  const open = (attachment: Attachment) => {
    if (onOpen !== undefined) {
      return () => onOpen(attachment);
    }
    return attachment.kind === "image" && attachment.url !== undefined
      ? () => setViewing(attachment.id)
      : undefined;
  };
  return (
    <>
      <ul
        data-slot="attachments"
        className={cn("flex min-w-0 flex-wrap items-end gap-1.5", className)}
        {...props}
      >
        {attachments.map((attachment) => (
          <li key={attachment.id} className="group/attachment relative min-w-0">
            <Item
              attachment={attachment}
              onOpen={open(attachment)}
              removable={onRemove !== undefined}
            />
            {onRemove === undefined ? null : (
              <button
                type="button"
                aria-label={`Remove ${attachment.name}`}
                onClick={() => onRemove(attachment)}
                className={cn(
                  "absolute grid size-5 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  attachment.kind === "image"
                    ? "-top-1.5 -right-1.5 bg-foreground text-background opacity-0 group-hover/attachment:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                    : "top-1 right-1 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                )}
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            )}
          </li>
        ))}
      </ul>
      <ImageViewer images={images} viewing={viewing} onViewingChange={setViewing} />
    </>
  );
}

function Item({
  attachment,
  onOpen,
  removable,
}: {
  readonly attachment: Attachment;
  readonly onOpen: (() => void) | undefined;
  readonly removable: boolean;
}) {
  const { kind, name, url, status = "ready", detail } = attachment;
  const shape =
    kind === "image" && url !== undefined
      ? "relative block size-14 overflow-hidden rounded-xl ring-1 ring-foreground/10"
      : cn(
          "flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-lg bg-secondary px-2 text-xs text-secondary-foreground",
          removable && "pr-7",
          status === "failed" && "bg-destructive/10 text-destructive",
        );
  const Icon = kind === "thread" ? MessagesSquareIcon : FileTextIcon;
  const mark: ReactNode =
    status === "uploading" ? (
      <WorkingDots className="size-3" />
    ) : status === "failed" ? (
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
    ) : (
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    );
  const content =
    kind === "image" && url !== undefined ? (
      <>
        <img src={url} alt={name} className="size-full object-cover" />
        {status === "ready" ? null : (
          <span className="absolute inset-0 grid place-items-center bg-background/70">
            {status === "uploading" ? (
              <WorkingDots />
            ) : (
              <TriangleAlertIcon aria-hidden className="size-4 text-destructive" />
            )}
          </span>
        )}
      </>
    ) : (
      <>
        {mark}
        <span className="truncate">{name}</span>
        {detail === undefined ? null : (
          <span className="shrink-0 text-muted-foreground">{detail}</span>
        )}
      </>
    );
  const title = status === "failed" ? `${name} was not uploaded` : name;
  return onOpen === undefined ? (
    <span title={title} className={shape}>
      {content}
    </span>
  ) : (
    <button
      type="button"
      title={title}
      onClick={onOpen}
      className={cn(
        shape,
        "outline-none hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      {content}
    </button>
  );
}

/** Pictures at their full size, one at a time. It is a `dialog`: Esc closes it, focus returns. */
export function ImageViewer({
  images,
  viewing,
  onViewingChange,
}: {
  images: ReadonlyArray<Attachment>;
  /** The id of the one shown. */
  viewing: string | undefined;
  onViewingChange: (id: string | undefined) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const at = images.findIndex((image) => image.id === viewing);
  const image = images[at];
  const shown = image !== undefined;
  useEffect(() => {
    if (shown) {
      dialog.current?.showModal();
    } else {
      dialog.current?.close();
    }
  }, [shown]);
  const move = (by: number) => {
    const next = images[(at + by + images.length) % images.length];
    onViewingChange(next?.id);
  };
  const button =
    "grid size-9 place-items-center rounded-full bg-black/50 text-white outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-white";
  return (
    <dialog
      ref={dialog}
      aria-label={image?.name}
      onClose={() => onViewingChange(undefined)}
      onClick={(event) => {
        // The backdrop is the dialog itself; the picture and the buttons are inside it.
        if (event.target === event.currentTarget) {
          onViewingChange(undefined);
        }
      }}
      onKeyDown={(event) => {
        if (images.length > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
      className="m-auto max-h-none max-w-none bg-transparent p-0 backdrop:bg-black/80"
    >
      {image === undefined ? null : (
        <figure className="relative">
          <img
            src={image.url}
            alt={image.name}
            className="max-h-[85dvh] max-w-[90dvw] rounded-lg object-contain"
          />
          <figcaption className="pt-2 text-center text-[13px] text-white/80">
            {image.name}
            {images.length > 1 ? (
              <span className="pl-2 tabular-nums opacity-70">
                {at + 1} of {images.length}
              </span>
            ) : null}
          </figcaption>
          <button
            type="button"
            aria-label="Close"
            onClick={() => onViewingChange(undefined)}
            className={cn(button, "absolute top-2 right-2")}
          >
            <XIcon aria-hidden className="size-4" />
          </button>
          {images.length > 1 ? (
            <>
              <button
                type="button"
                aria-label="Previous picture"
                onClick={() => move(-1)}
                className={cn(button, "absolute top-1/2 left-2 -translate-y-1/2")}
              >
                <ChevronLeftIcon aria-hidden className="size-4" />
              </button>
              <button
                type="button"
                aria-label="Next picture"
                onClick={() => move(1)}
                className={cn(button, "absolute top-1/2 right-2 -translate-y-1/2")}
              >
                <ChevronRightIcon aria-hidden className="size-4" />
              </button>
            </>
          ) : null}
        </figure>
      )}
    </dialog>
  );
}
