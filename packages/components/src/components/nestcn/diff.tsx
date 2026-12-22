"use client";

import { FileDiffIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { DiffStat, PlainDiffLines } from "@/components/nestcn/diff-lines";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { basename, dirname, plural } from "@/lib/agent-format";
import { countFile, diffTexts, parsePatch } from "@/lib/patch";
import type { DiffHunk, PatchFile } from "@/lib/patch";
import { Highlight, languageOf } from "@/components/nestcn/highlight";
import { cn } from "@/lib/utils";

export { DiffStat };

/** The lines of a hunk, colored as their language. */
export function DiffLines({
  lang,
  ...props
}: Omit<ComponentProps<typeof PlainDiffLines>, "code"> & {
  /** The language its lines are colored as: `languageOf` has a file's. */
  lang?: string | undefined;
}) {
  return (
    <PlainDiffLines
      code={(text) => <Highlight code={text} lang={lang} className="pr-4 whitespace-pre" />}
      {...props}
    />
  );
}

const MAX_LINES = 400;

/** One file's changes under its name. */
export function FileDiff({
  file,
  defaultOpen = true,
  actions,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  file: PatchFile;
  defaultOpen?: boolean | undefined;
  /** What can be done with the file, at the right of its name. */
  actions?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const total = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  let room = all ? Number.POSITIVE_INFINITY : MAX_LINES;
  const hunks: Array<DiffHunk> = [];
  for (const hunk of file.hunks) {
    if (room <= 0) {
      break;
    }
    hunks.push({ ...hunk, lines: hunk.lines.slice(0, room) });
    room -= hunk.lines.length;
  }
  return (
    <Fold
      data-slot="file-diff"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 overflow-hidden rounded-xl bg-card", className)}
      {...props}
    >
      <div className="flex items-center gap-1 pr-2">
        <FoldTrigger className="flex-1 items-baseline gap-2 rounded-xl px-3 py-2 text-[13px] leading-5 focus-visible:ring-inset">
          <FoldChevron />
          <span className="truncate font-medium">{basename(file.path)}</span>
          <span className="min-w-0 shrink-[4] truncate text-xs text-muted-foreground">
            {file.oldPath === undefined ? dirname(file.path) : `from ${file.oldPath}`}
          </span>
          <DiffStat {...countFile(file)} className="ml-auto pl-2" />
        </FoldTrigger>
        {actions}
      </div>
      <FoldContent className="pb-2">
        {file.binary ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">A binary file.</p>
        ) : (
          hunks.map((hunk, index) => (
            <div key={index}>
              {/* The first hunk of a file that starts at its first line skips nothing. */}
              {index === 0 && (hunk.lines[0]?.new ?? hunk.lines[0]?.old ?? 1) === 1 ? null : (
                <div className="my-1 h-px bg-border" />
              )}
              <DiffLines lines={hunk.lines} lang={languageOf(file.path)} />
            </div>
          ))
        )}
        {all || total <= MAX_LINES ? null : (
          <button
            type="button"
            onClick={() => setAll(true)}
            className="w-full px-3 pt-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
          >
            Show {plural(total - MAX_LINES, "more line")}
          </button>
        )}
      </FoldContent>
    </Fold>
  );
}

/** What a tool call says it changed in a file: its text before and after. */
export function EditDiff({
  path,
  before,
  after,
  ...props
}: Omit<ComponentProps<typeof FileDiff>, "file"> & {
  path: string;
  before?: string | undefined;
  after?: string | undefined;
}) {
  const file = useMemo(
    () => ({ path, binary: false, hunks: [diffTexts(before, after)] }),
    [path, before, after],
  );
  return <FileDiff file={file} {...props} />;
}

/** A whole patch, as `git diff` prints it. */
export function PatchDiff({
  patch,
  defaultOpen,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  patch: string;
  defaultOpen?: boolean | undefined;
}) {
  const files = useMemo(() => parsePatch(patch), [patch]);
  return (
    <div data-slot="patch-diff" className={cn("flex flex-col gap-2", className)} {...props}>
      {files.map((file) => (
        <FileDiff key={file.path} file={file} defaultOpen={defaultOpen} />
      ))}
    </div>
  );
}

export interface ChangedFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly status?: "added" | "modified" | "deleted" | "renamed" | undefined;
}

/** The files a run touched, in one line that opens to them. */
export function ChangedFiles({
  files,
  onSelect,
  defaultOpen,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  files: ReadonlyArray<ChangedFile>;
  /** Makes each file a button, such as one that opens its diff beside the thread. */
  onSelect?: ((file: ChangedFile) => void) | undefined;
  defaultOpen?: boolean | undefined;
}) {
  const row =
    "flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1 text-left text-[13px] leading-5 outline-none";
  const line = (file: ChangedFile) => (
    <>
      <span className={cn("truncate", file.status === "deleted" && "line-through opacity-70")}>
        {basename(file.path)}
      </span>
      <span className="min-w-0 shrink-[4] truncate text-xs text-muted-foreground">
        {dirname(file.path)}
      </span>
      {file.status === "added" ? (
        <span className="shrink-0 text-xs text-success-foreground">New</span>
      ) : null}
      <DiffStat additions={file.additions} deletions={file.deletions} className="ml-auto pl-2" />
    </>
  );
  return (
    <Fold
      data-slot="changed-files"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 rounded-xl bg-card", className)}
      {...props}
    >
      <FoldTrigger className="w-full items-baseline gap-2 px-3 py-2 text-[13px] leading-5">
        <FileDiffIcon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span className="font-medium">{plural(files.length, "file")} changed</span>
        <DiffStat
          additions={files.reduce((sum, file) => sum + file.additions, 0)}
          deletions={files.reduce((sum, file) => sum + file.deletions, 0)}
        />
        <FoldChevron className="ml-auto" />
      </FoldTrigger>
      <FoldContent className="px-1 pb-1.5">
        <ul>
          {files.map((file) => (
            <li key={file.path}>
              {onSelect === undefined ? (
                <div className={row}>{line(file)}</div>
              ) : (
                <button
                  type="button"
                  onClick={() => onSelect(file)}
                  className={cn(
                    row,
                    "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70",
                  )}
                >
                  {line(file)}
                </button>
              )}
            </li>
          ))}
        </ul>
      </FoldContent>
    </Fold>
  );
}
