import { ChangedFiles, DiffStat, EditDiff, PatchDiff } from "@/components/nestcn/diff";
import type { ChangedFile } from "@/components/nestcn/diff";

const before = `const start = Effect.fn("Workspace.start")(function* (name: string) {
  const git = yield* Git;
  const path = yield* worktreePath(name);
  yield* git.run("worktree", "add", path, name);
  return path;
});
`;

const after = `const start = Effect.fn("Workspace.start")(function* (name: string) {
  const git = yield* Git;
  const path = yield* worktreePath(name);
  // Git reads a short name as a tag first: a branch is asked for by its full ref.
  const branch = \`refs/heads/\${name}\`;
  const from = (yield* git.hasRef(branch)) ? branch : name;
  yield* git.run("worktree", "add", path, from);
  return path;
});
`;

const Edit = () => <EditDiff path="packages/core/src/Workspace.ts" before={before} after={after} />;

const patch = `diff --git a/packages/core/src/Git.ts b/packages/core/src/Git.ts
index 1b2c3d4..5e6f7a8 100644
--- a/packages/core/src/Git.ts
+++ b/packages/core/src/Git.ts
@@ -40,6 +40,11 @@ export const make = Effect.gen(function* () {
   const run = (...args: ReadonlyArray<string>) => exec("git", args);
 
+  /** Whether a full ref exists. */
+  const hasRef = (ref: string) =>
+    run("show-ref", "--verify", "--quiet", ref).pipe(Effect.as(true));
+
   const head = run("rev-parse", "HEAD");
@@ -88,4 +93,4 @@ export const make = Effect.gen(function* () {
-  return { run, head };
+  return { run, hasRef, head };
 });
diff --git a/docs/guide/workspaces.md b/docs/guide/workspaces.md
index 2222222..3333333 100644
--- a/docs/guide/workspaces.md
+++ b/docs/guide/workspaces.md
@@ -12,3 +12,4 @@ A worktree starts from a branch, a tag or a commit.
 
-A short name is read as git reads it.
+A name a branch and a tag share is the branch.
+
 Its files are its own.
`;

const Patch = () => <PatchDiff patch={patch} />;

const files: ReadonlyArray<ChangedFile> = [
  { path: "packages/core/src/Workspace.ts", additions: 4, deletions: 1 },
  { path: "packages/core/src/Git.ts", additions: 6, deletions: 1 },
  { path: "packages/core/test/workspace.test.ts", additions: 58, deletions: 0 },
  { path: ".changeset/quiet-owls-branch.md", additions: 5, deletions: 0, status: "added" },
  { path: "packages/core/src/ref-names.ts", additions: 0, deletions: 31, status: "deleted" },
];

const Files = () => <ChangedFiles files={files} defaultOpen onSelect={() => {}} />;

const Stat = () => (
  <div className="flex gap-6">
    <DiffStat additions={128} deletions={17} />
    <DiffStat additions={9} deletions={0} />
    <DiffStat additions={0} deletions={31} />
  </div>
);

export default {
  "One edit": Edit,
  "What a run changed": Files,
  "A whole patch": Patch,
  "Just the numbers": Stat,
};
