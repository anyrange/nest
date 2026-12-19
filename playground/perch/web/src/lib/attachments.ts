// What clicking an attachment does: an image opens in the window's viewer, any other file in the
// system's default app (by Electron's shell, `electron/main.ts`), and a link in the browser.
// Pure, so the tests read it; `Attachments.tsx` does the opening.

/** An attachment as a message carries it (Nest's `Attachment`): a path, a URL, bytes or an id. */
export type AttachmentLike =
  | {
      readonly path: string;
      readonly name?: string | undefined;
      readonly mediaType?: string | undefined;
    }
  | {
      readonly url: string;
      readonly name?: string | undefined;
      readonly mediaType?: string | undefined;
    }
  | { readonly data: string; readonly name?: string | undefined; readonly mediaType: string }
  | {
      readonly id: string;
      readonly name?: string | undefined;
      readonly mediaType?: string | undefined;
    };

/** What opening an attachment does. */
export type OpenTarget =
  /** Shown in the window's viewer, from `src`. */
  | { readonly kind: "image"; readonly name: string; readonly src: string }
  /** Bytes the backend keeps (or a `data:` URL): fetched to a file, which the system opens. */
  | { readonly kind: "file"; readonly name: string; readonly url: string }
  /** A file on this machine, which the system opens. */
  | { readonly kind: "path"; readonly name: string; readonly path: string }
  /** A web address, which the browser opens. */
  | { readonly kind: "link"; readonly name: string; readonly url: string };

/** The last part of a path or URL, without its query. */
const lastPart = (where: string): string =>
  where
    .replace(/[?#].*$/, "")
    .split(/[\\/]/)
    .findLast((part) => part !== "") ?? where;

/** An attachment's name, as Nest's `attachmentName` gives it. */
export const attachmentName = (attachment: AttachmentLike): string => {
  if (attachment.name !== undefined && attachment.name !== "") {
    return attachment.name;
  }
  if ("path" in attachment) {
    return lastPart(attachment.path);
  }
  if ("url" in attachment) {
    return lastPart(attachment.url);
  }
  return "data" in attachment ? attachment.mediaType : "Attachment";
};

const isImage = (mediaType: string | undefined): boolean =>
  mediaType?.toLowerCase().startsWith("image/") === true;

/**
 * What opening `attachment` does. `urlOf` gives the backend's address of bytes it keeps by id.
 * An image on disk is opened by the system: the window, served over HTTP, cannot read a file.
 */
export const openTarget = (
  attachment: AttachmentLike,
  urlOf: (id: string) => string,
): OpenTarget => {
  const name = attachmentName(attachment);
  if ("path" in attachment) {
    return { kind: "path", name, path: attachment.path };
  }
  if ("url" in attachment) {
    if (isImage(attachment.mediaType) && /^https?:\/\//i.test(attachment.url)) {
      return { kind: "image", name, src: attachment.url };
    }
    return { kind: "link", name, url: attachment.url };
  }
  if ("data" in attachment) {
    const url = `data:${attachment.mediaType};base64,${attachment.data}`;
    return isImage(attachment.mediaType)
      ? { kind: "image", name, src: url }
      : { kind: "file", name, url };
  }
  const url = urlOf(attachment.id);
  return isImage(attachment.mediaType)
    ? { kind: "image", name, src: url }
    : { kind: "file", name, url };
};

/** The image `delta` steps from `index` among `count`, around from the last to the first. */
export const stepImage = (index: number, delta: number, count: number): number =>
  count === 0 ? 0 : (((index + delta) % count) + count) % count;
