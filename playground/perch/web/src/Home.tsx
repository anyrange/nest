// A new thread: which project, where it works (the project's checkout, or a worktree of its own
// from a branch), and its first message. Sending it dispatches to Nest's agent with the thread's
// creation data; the window opens the thread Nest made.
import { ChevronDown, FolderPlus, GitBranch, Laptop, PanelLeft, Plus } from "lucide-react";
import { useEffect, useState } from "react";

import type { WorkspaceMode } from "../../shared/api.ts";
import { addProjectFlow, checkoutBranch, startThread } from "./actions.ts";
import { BranchPicker } from "./BranchPicker.tsx";
import { Composer, useComposerSettings } from "./Composer.tsx";
import { load, save } from "./lib/persist.ts";
import { fail, go, refreshGit, setState, useStore } from "./lib/store.ts";
import { Picker, ProjectIcon } from "./Picker.tsx";
import { Mark, MenuButton, mod } from "./ui.tsx";

export const Home = ({ projectId }: { readonly projectId: string | undefined }) => {
  const projects = useStore((state) => state.projects);
  const sidebar = useStore((state) => state.sidebar);
  const git = useStore((state) => state.git);
  const boot = useStore((state) => state.boot);
  const project = projects.find((each) => each.id === projectId) ?? projects[0];
  const info = project === undefined ? undefined : git[project.id];
  const [workspace, setWorkspace] = useState<WorkspaceMode>(() => load("home.workspace", "local"));
  const [base, setBase] = useState<string | undefined>();
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const [settings, update] = useComposerSettings("new");
  useEffect(() => save("home.workspace", workspace), [workspace]);
  // A base is a branch of one project: another project starts on its own default.
  const [baseFor, setBaseFor] = useState(project?.id);
  if (baseFor !== project?.id) {
    setBaseFor(project?.id);
    setBase(undefined);
  }
  const shownProject = project?.id;
  useEffect(() => {
    if (shownProject !== undefined) {
      void refreshGit(shownProject);
    }
  }, [shownProject]);
  const canWorktree = project?.git === true && info?.head !== undefined;
  const mode: WorkspaceMode = canWorktree ? workspace : "local";

  return (
    <div className="conversation">
      <div className={`header drag${sidebar ? "" : " collapsed-sidebar"}`}>
        {sidebar ? null : (
          <button
            type="button"
            className="icon-button glass-button"
            title={`Show sidebar (${mod}B)`}
            onClick={() => setState({ sidebar: true })}
          >
            <PanelLeft size={16} />
          </button>
        )}
      </div>
      <div className="home">
        {project === undefined ? (
          <div className="empty-projects">
            <Mark size={44} className="home-mark" />
            <h1>Welcome to Perch</h1>
            <p className="lede">
              Add a folder you work in. Each thread is an agent working there, on Claude Code,
              Codex, Antigravity, Pi or any harness Nest runs
              {boot?.fake === true ? ", or the demo harness, which needs no sign-in" : ""}.
            </p>
            <button type="button" className="button primary" onClick={addProjectFlow}>
              <FolderPlus size={15} /> Add a project
            </button>
          </div>
        ) : (
          <>
            <h1 className="home-title">
              What should we build in{" "}
              <button
                type="button"
                className="home-project"
                aria-expanded={picking !== null}
                onClick={(event) => setPicking(picking === null ? event.currentTarget : null)}
              >
                {project.name}
              </button>
              ?
            </h1>
            <Composer
              draftKey={`new.${project.id}`}
              settings={settings}
              onSettings={update}
              project={project.id}
              root={project.path}
              running={false}
              placeholder="Ask anything. @ files or threads"
              autoFocus
              branch={
                info === undefined || !info.repo ? undefined : mode === "worktree" ? (
                  <BranchPicker
                    info={info}
                    current={base ?? info.branch}
                    title="The branch the worktree starts from"
                    onPick={setBase}
                  />
                ) : (
                  <BranchPicker
                    info={info}
                    current={info.branch}
                    title="Switch the checkout's branch"
                    onPick={(branch) => void checkoutBranch(project.id, branch)}
                  />
                )
              }
              under={
                <>
                  <MenuButton
                    className="picker under"
                    title="Where it works"
                    width={280}
                    label={
                      <>
                        {mode === "worktree" ? <GitBranch size={14} /> : <Laptop size={14} />}
                        <span className="label">
                          {mode === "worktree" ? "New worktree" : "Local checkout"}
                        </span>

                        <ChevronDown size={12} className="dim" />
                      </>
                    }
                    entries={() => [
                      {
                        key: "local",
                        label: "Local checkout",
                        detail: "Works in the project's folder, beside you",
                        checked: mode === "local",
                        onSelect: () => setWorkspace("local"),
                      },
                      {
                        key: "worktree",
                        label: "New worktree",
                        detail: canWorktree
                          ? "A git worktree of its own, so threads do not collide"
                          : "Needs a git repository with a commit",
                        checked: mode === "worktree",
                        disabled: !canWorktree,
                        onSelect: () => setWorkspace("worktree"),
                      },
                    ]}
                  />
                </>
              }
              onSend={async (message, attachments, sendSettings) => {
                try {
                  await startThread(
                    message,
                    {
                      project: project.id,
                      root: project.path,
                      workspace: mode,
                      ...(mode === "worktree" && base !== undefined ? { base } : {}),
                    },
                    sendSettings,
                    attachments,
                  );
                  return true;
                } catch (error) {
                  fail(error);
                  return false;
                }
              }}
            />
            {picking === null ? null : (
              <Picker
                anchor={picking}
                align="center"
                placeholder="Search projects…"
                onClose={() => setPicking(null)}
                items={[
                  {
                    key: "add",
                    label: "Add project",
                    icon: <Plus size={15} />,
                    always: true,
                    onSelect: addProjectFlow,
                  },
                  ...projects.map((each) => ({
                    key: each.id,
                    label: each.name,
                    keywords: each.path,
                    icon: <ProjectIcon project={each} />,
                    checked: each.id === project.id,
                    onSelect: () => go({ kind: "home", project: each.id }),
                  })),
                ]}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
};
