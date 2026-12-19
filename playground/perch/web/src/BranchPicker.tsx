// The branch under the composer, as T3 has it: a button that opens a search of the refs, the
// current branch first, then the local ones and the remotes'.
import { GitBranch } from "lucide-react";
import { useState } from "react";

import type { GitInfo } from "../../shared/api.ts";
import { Picker } from "./Picker.tsx";

export const BranchPicker = ({
  info,
  current,
  title,
  onPick,
}: {
  readonly info: GitInfo;
  /** The branch shown: the checkout's, or the one a new worktree starts from. */
  readonly current: string | undefined;
  readonly title: string;
  readonly onPick: (branch: string) => void;
}) => {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const locals = info.branches;
  const remotes = (info.remotes ?? []).filter(
    (remote) => !locals.includes(remote.slice(remote.indexOf("/") + 1)),
  );
  const ordered = [
    ...(current === undefined ? [] : [current]),
    ...locals.filter((each) => each !== current),
    ...remotes.filter((each) => each !== current),
  ];
  return (
    <>
      <button
        type="button"
        className="picker under"
        title={title}
        aria-expanded={anchor !== null}
        onClick={(event) => setAnchor(anchor === null ? event.currentTarget : null)}
      >
        <GitBranch size={14} />
        <span className="label">{current ?? info.head ?? "No branch"}</span>
      </button>
      {anchor === null ? null : (
        <Picker
          anchor={anchor}
          align="end"
          width={360}
          placeholder="Search refs…"
          onClose={() => setAnchor(null)}
          items={ordered.map((branch) => ({
            key: branch,
            label: branch,
            trailing:
              branch === current ? (
                <span className="picker-note">current</span>
              ) : remotes.includes(branch) ? (
                <span className="picker-note">remote</span>
              ) : undefined,
            onSelect: () => {
              if (branch !== current) {
                onPick(branch);
              }
            },
          }))}
        />
      )}
    </>
  );
};
