// Diffs of a working tree, and checkpoints of it: captured, compared and restored without a change
// to the branch, `HEAD` or the index. Each test has a repository of its own.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Checkpoints from "@nest/core/Checkpoints";
import * as Workspace from "@nest/core/Workspace";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const temporary = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const write = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
};

const read = (root: string, name: string) => readFileSync(join(root, name), "utf8");

const empty = () => {
  const repo = temporary("nest-checkpoint-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "nest@example.com");
  git(repo, "config", "user.name", "Nest");
  return repo;
};

const repository = () => {
  const repo = empty();
  write(repo, {
    ".gitignore": "node_modules\n*.log\n.env\n",
    "app.txt": "one\ntwo\nthree\n",
    "gone.txt": "a file that will be deleted\n",
    "src/deep/code.ts": "export const a = 1;\n",
  });
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
};

/** Every file but git's own, with its text (a link's target). */
const tree = (root: string, at = ""): Record<string, string> =>
  Object.assign(
    {},
    ...readdirSync(join(root, at), { withFileTypes: true })
      .filter((entry) => entry.name !== ".git")
      .map((entry) => {
        const name = join(at, entry.name);
        return entry.isDirectory()
          ? tree(root, name)
          : { [name]: entry.isSymbolicLink() ? "link" : read(root, name) };
      }),
  ) as Record<string, string>;

/** What must stay: the branch, `HEAD`, its history and the index, byte for byte. */
const untouched = (repo: string) => ({
  head: readFileSync(join(repo, ".git", "HEAD"), "utf8"),
  branches: git(repo, "for-each-ref", "refs/heads"),
  index: existsSync(join(repo, ".git", "index"))
    ? readFileSync(join(repo, ".git", "index")).toString("hex")
    : "",
});

const summary = (result: Workspace.DiffResult) =>
  Object.fromEntries(result.files.map(({ path, status }) => [path, status]));

const run = <A, E>(effect: Effect.Effect<A, E, Workspace.Services>) =>
  effect.pipe(Effect.provide(NodeServices.layer));

describe("Workspace.diff", () => {
  it.live("compares the working tree with HEAD: staged, unstaged and untracked files", () => {
    const repo = repository();
    write(repo, {
      "app.txt": "one\n2\nthree\nfour\n",
      "staged.txt": "staged\n",
      "new dir/nouveau é.txt": "x\ny\n",
      "node_modules/pkg/index.js": "ignored\n",
      "image.bin": "\0\u0001\0",
    });
    git(repo, "add", "staged.txt");
    rmSync(join(repo, "gone.txt"));
    const before = untouched(repo);
    return Effect.gen(function* () {
      const result = yield* Workspace.diff(repo);
      assert.deepStrictEqual(
        result.files.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
        [
          { path: "app.txt", status: "modified", additions: 2, deletions: 1, binary: false },
          { path: "gone.txt", status: "deleted", additions: 0, deletions: 1, binary: false },
          { path: "image.bin", status: "untracked", additions: 0, deletions: 0, binary: true },
          {
            path: "new dir/nouveau é.txt",
            status: "untracked",
            additions: 2,
            deletions: 0,
            binary: false,
          },
          { path: "staged.txt", status: "added", additions: 1, deletions: 0, binary: false },
        ],
      );
      assert.strictEqual(result.base, git(repo, "rev-parse", "HEAD"));
      assert.isFalse("head" in result);
      assert.isFalse(result.truncated);
      assert.deepStrictEqual([result.totalAdditions, result.totalDeletions], [5, 2]);
      assert.include(result.patch, "+++ b/new dir/nouveau é.txt");
      assert.include(result.patch, "-two\n+2\n");

      const tracked = yield* Workspace.diff(repo, { includeUntracked: false });
      assert.deepStrictEqual(summary(tracked), {
        "app.txt": "modified",
        "gone.txt": "deleted",
        "staged.txt": "added",
      });
      assert.notInclude(tracked.patch, "nouveau");
      const excluded = yield* Workspace.diff(repo, { excludePaths: ["new dir/", "app.txt"] });
      assert.deepStrictEqual(Object.keys(summary(excluded)).toSorted(), [
        "gone.txt",
        "image.bin",
        "staged.txt",
      ]);
      assert.deepStrictEqual(untouched(repo), before);
    }).pipe(run);
  });

  it.live("compares two refs, or a ref with the working tree, whatever the configuration", () => {
    const repo = repository();
    const first = git(repo, "rev-parse", "HEAD");
    renameSync(join(repo, "gone.txt"), join(repo, "moved.txt"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "move");
    git(repo, "tag", "moved");
    write(repo, { "app.txt": "changed\n" });
    for (const [key, value] of [
      ["diff.noprefix", "true"],
      ["diff.external", "false"],
      ["diff.renames", "false"],
      ["color.ui", "always"],
      ["status.showUntrackedFiles", "no"],
    ] as const) {
      git(repo, "config", key, value);
    }
    return Effect.gen(function* () {
      const between = yield* Workspace.diff(repo, { fromRef: first, toRef: "moved" });
      assert.deepStrictEqual(between.files, [
        {
          path: "moved.txt",
          oldPath: "gone.txt",
          status: "renamed",
          additions: 0,
          deletions: 0,
          binary: false,
        },
      ]);
      assert.deepStrictEqual(
        [between.base, between.head],
        [first, git(repo, "rev-parse", "moved")],
      );
      // From a directory of the repository: all of it still, from its root.
      const working = yield* Workspace.diff(join(repo, "src"), { fromRef: first });
      assert.deepStrictEqual(summary(working), { "app.txt": "modified", "moved.txt": "renamed" });
      assert.match(working.patch, /^diff --git a\/app\.txt b\/app\.txt\n/);
      const clean = yield* Workspace.diff(repo, { fromRef: "moved", toRef: "HEAD" });
      assert.deepStrictEqual([clean.files, clean.patch, clean.truncated], [[], "", false]);
    }).pipe(run);
  });

  it.live("leaves out changes of whitespace alone with ignoreWhitespace", () => {
    const repo = repository();
    write(repo, { "app.txt": "one\n  two\nthree\n", "gone.txt": "other\n" });
    return Effect.gen(function* () {
      assert.lengthOf((yield* Workspace.diff(repo)).files, 2);
      const result = yield* Workspace.diff(repo, { ignoreWhitespace: true });
      assert.deepStrictEqual(summary(result), { "gone.txt": "modified" });
      assert.notInclude(result.patch, "app.txt");
    }).pipe(run);
  });

  it.live("cuts the patch at a whole line and still counts every file", () => {
    const repo = repository();
    write(repo, { "long.txt": "é line of text\n".repeat(30_000) });
    return Effect.gen(function* () {
      const result = yield* Workspace.diff(repo, { maxPatchBytes: 1000 });
      assert.isTrue(result.truncated);
      assert.isAtMost(Buffer.byteLength(result.patch), 1000);
      assert.isAbove(Buffer.byteLength(result.patch), 900);
      assert.match(result.patch, /\+é line of text\n$/);
      assert.strictEqual(result.totalAdditions, 30_000);
      const byDefault = yield* Workspace.diff(repo);
      assert.isTrue(byDefault.truncated);
      assert.isAtMost(Buffer.byteLength(byDefault.patch), 256_000);
      const whole = yield* Workspace.diff(repo, { maxPatchBytes: 10_000_000 });
      assert.isFalse(whole.truncated);
      const exact = yield* Workspace.diff(repo, {
        maxPatchBytes: Buffer.byteLength(whole.patch),
      });
      assert.deepStrictEqual([exact.truncated, exact.patch], [false, whole.patch]);
      const none = yield* Workspace.diff(repo, { maxPatchBytes: 0 });
      assert.deepStrictEqual([none.truncated, none.patch, none.files.length], [true, "", 1]);
    }).pipe(run);
  });

  it.live("works without commits, and during a merge conflict", () => {
    const bare = empty();
    const repo = repository();
    git(repo, "checkout", "-q", "-b", "other");
    write(repo, { "app.txt": "theirs\n" });
    git(repo, "commit", "-qam", "theirs");
    git(repo, "checkout", "-q", "main");
    write(repo, { "app.txt": "ours\n" });
    git(repo, "commit", "-qam", "ours");
    assert.throws(() => git(repo, "merge", "-q", "other"));
    return Effect.gen(function* () {
      assert.deepStrictEqual((yield* Workspace.diff(bare)).files, []);
      write(bare, { "a.txt": "a\n", "b.txt": "b\n" });
      git(bare, "add", "a.txt");
      const result = yield* Workspace.diff(bare);
      assert.deepStrictEqual(summary(result), { "a.txt": "added", "b.txt": "untracked" });
      assert.isFalse("base" in result);
      const conflict = yield* Workspace.diff(repo);
      assert.deepStrictEqual(summary(conflict), { "app.txt": "modified" });
      assert.include(conflict.patch, "+<<<<<<< HEAD");
    }).pipe(run);
  });

  it.live("leaves out a repository nested in it", () => {
    const repo = repository();
    write(repo, { "nested/file.txt": "x\n", "new.txt": "new\n" });
    git(join(repo, "nested"), "init", "-q");
    return Effect.gen(function* () {
      assert.deepStrictEqual(summary(yield* Workspace.diff(repo)), { "new.txt": "untracked" });
    }).pipe(run);
  });

  it.live("refuses a directory that is no repository, and a ref that is none", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const outside = yield* Effect.flip(Workspace.diff(temporary("nest-plain-")));
      assert.strictEqual(outside.reason, "not_git");
      for (const fromRef of ["nowhere", "--output=/tmp/x", ""]) {
        const error = yield* Effect.flip(Workspace.diff(repo, { fromRef }));
        assert.deepStrictEqual([error.reason, error.name], ["invalid_ref", fromRef]);
      }
    }).pipe(run);
  });
});

describe("checkpoints", () => {
  it.live("a clean working tree's checkpoint is HEAD itself", () => {
    const repo = repository();
    write(repo, { "node_modules/pkg/index.js": "ignored\n" });
    const before = untouched(repo);
    return Effect.gen(function* () {
      const head = git(repo, "rev-parse", "HEAD");
      assert.deepStrictEqual(yield* Checkpoints.capture(repo, { id: "run/1" }), {
        id: "run/1",
        ref: "refs/nest/checkpoints/run/1",
        commit: head,
        head,
        cleanHead: true,
      });
      assert.strictEqual(git(repo, "rev-parse", "refs/nest/checkpoints/run/1"), head);
      assert.deepStrictEqual(untouched(repo), before);
    }).pipe(run);
  });

  it.live("a dirty one is a commit of every file, apart from the branch and the index", () => {
    const repo = repository();
    write(repo, {
      "app.txt": "staged\n",
      "new/file.txt": "new\n",
      "debug.log": "ignored\n",
      "forced.log": "added though ignored\n",
    });
    git(repo, "add", "app.txt");
    git(repo, "add", "-f", "forced.log");
    write(repo, { "app.txt": "staged\nand not\n" });
    rmSync(join(repo, "gone.txt"));
    const before = untouched(repo);
    const status = git(repo, "status", "--porcelain");
    return Effect.gen(function* () {
      const snapshot = yield* Checkpoints.capture(repo, { id: "dirty", message: "before turn 2" });
      assert.isFalse(snapshot.cleanHead);
      assert.strictEqual(snapshot.head, git(repo, "rev-parse", "HEAD"));
      assert.notStrictEqual(snapshot.commit, snapshot.head);
      assert.strictEqual(git(repo, "rev-parse", `${snapshot.ref}^`), snapshot.head);
      assert.strictEqual(
        git(repo, "log", "-1", "--format=%an: %B", snapshot.ref),
        "Nest: before turn 2",
      );
      assert.deepStrictEqual(git(repo, "ls-tree", "-r", "--name-only", snapshot.ref).split("\n"), [
        ".gitignore",
        "app.txt",
        "forced.log",
        "new/file.txt",
        "src/deep/code.ts",
      ]);
      assert.strictEqual(git(repo, "show", `${snapshot.ref}:app.txt`), "staged\nand not");
      assert.deepStrictEqual(untouched(repo), before);
      assert.strictEqual(git(repo, "status", "--porcelain"), status);
      assert.strictEqual(git(repo, "log", "--format=%s"), "init");
    }).pipe(run);
  });

  it.live("sees a change that kept the file's size, right after it was staged", () => {
    const repo = repository();
    return Effect.gen(function* () {
      for (let turn = 0; turn < 5; turn++) {
        write(repo, { "app.txt": `${turn} a\n` });
        git(repo, "add", "app.txt");
        write(repo, { "app.txt": `${turn} b\n` });
        const { ref } = yield* Checkpoints.capture(repo, { id: "racy" });
        assert.strictEqual(git(repo, "show", `${ref}:app.txt`), `${turn} b`);
      }
    }).pipe(run);
  });

  it.live("holds and restores files marked unchanged, which git status does not show", () => {
    const repo = repository();
    git(repo, "update-index", "--assume-unchanged", "app.txt");
    write(repo, { "app.txt": "local\n" });
    return Effect.gen(function* () {
      const { ref, cleanHead } = yield* Checkpoints.capture(repo, { id: "marked" });
      assert.isFalse(cleanHead);
      write(repo, { "app.txt": "changed again\n" });
      yield* Checkpoints.restore(repo, ref);
      assert.strictEqual(read(repo, "app.txt"), "local\n");
    }).pipe(run);
  });

  it.live("restores what was changed, deleted and created, and keeps what is ignored", () => {
    const repo = repository();
    write(repo, {
      "app.txt": "at the checkpoint\n",
      "draft.txt": "untracked at the checkpoint\n",
      "node_modules/pkg/index.js": "installed\n",
      ".env": "SECRET=1\n",
    });
    symlinkSync("app.txt", join(repo, "link"));
    mkdirSync(join(repo, "empty"));
    const files = tree(repo);
    return Effect.gen(function* () {
      const { ref } = yield* Checkpoints.capture(repo, { id: "turn" });
      write(repo, {
        "app.txt": "changed\n",
        "draft.txt": "changed\n",
        "created/deep/file.txt": "created\n",
        "staged.txt": "created and staged\n",
        "node_modules/pkg/index.js": "still installed\n",
      });
      git(repo, "add", "staged.txt");
      rmSync(join(repo, "link"));
      rmSync(join(repo, "gone.txt"));
      // A file where a directory was, and a link out of the repository where another was.
      rmSync(join(repo, "src"), { recursive: true });
      const outside = temporary("nest-outside-");
      write(outside, { "deep/code.ts": "outside\n" });
      symlinkSync(outside, join(repo, "src"));
      const before = untouched(repo);
      yield* Checkpoints.restore(repo, ref);
      assert.deepStrictEqual(tree(repo), {
        ...files,
        "node_modules/pkg/index.js": "still installed\n",
      });
      assert.isTrue(lstatSync(join(repo, "link")).isSymbolicLink());
      assert.isFalse(existsSync(join(repo, "created")));
      assert.isTrue(existsSync(join(repo, "empty")));
      assert.strictEqual(read(outside, "deep/code.ts"), "outside\n");
      assert.deepStrictEqual(untouched(repo), before);
      // Once more: nothing is left to do.
      yield* Checkpoints.restore(repo, ref);
      assert.deepStrictEqual((yield* Checkpoints.diff(repo, ref)).files, []);
    }).pipe(run);
  });

  it.live("restores across commits made since, without moving the branch", () => {
    const repo = repository();
    const files = tree(repo);
    return Effect.gen(function* () {
      const { ref } = yield* Checkpoints.capture(repo, { id: "before" });
      write(repo, { "app.txt": "committed\n", "later/file.txt": "committed\n" });
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "later");
      const head = git(repo, "rev-parse", "HEAD");
      yield* Checkpoints.restore(join(repo, "src"), ref);
      assert.deepStrictEqual(tree(repo), files);
      assert.strictEqual(git(repo, "rev-parse", "HEAD"), head);
      assert.strictEqual(git(repo, "branch", "--show-current"), "main");
    }).pipe(run);
  });

  it.live("keeps what the checkpoint ignored, whatever the ignore rules say since", () => {
    const repo = repository();
    write(repo, { ".env": "SECRET=1\n", "src/trace.log": "kept\n" });
    const files = tree(repo);
    return Effect.gen(function* () {
      const { ref } = yield* Checkpoints.capture(repo, { id: "rules" });
      write(repo, {
        ".gitignore": "hidden\n",
        "src/.gitignore": "!trace.log\nalso\n",
        hidden: "created\n",
        "src/also/file.txt": "created\n",
      });
      git(repo, "add", "-f", ".env");
      yield* Checkpoints.restore(repo, ref);
      assert.deepStrictEqual(tree(repo), files);
    }).pipe(run);
  });

  it.live("refuses to delete ignored files that are in the way, unless forced", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const { ref } = yield* Checkpoints.capture(repo, { id: "way" });
      rmSync(join(repo, "gone.txt"));
      write(repo, { "app.txt": "changed\n", "gone.txt/output.log": "ignored\n" });
      const files = tree(repo);
      const error = yield* Effect.flip(Checkpoints.restore(repo, ref));
      assert.deepStrictEqual([error.reason, error.ref], ["unsafe_restore", ref]);
      assert.include(String(error.cause), "gone.txt/output.log");
      assert.deepStrictEqual(tree(repo), files);
      yield* Checkpoints.restore(repo, ref, { force: true });
      assert.strictEqual(read(repo, "gone.txt"), "a file that will be deleted\n");
      assert.strictEqual(read(repo, "app.txt"), "one\ntwo\nthree\n");

      // One that is not ignored was created since: it goes as any other.
      rmSync(join(repo, "gone.txt"));
      write(repo, { "gone.txt/output.txt": "created\n" });
      yield* Checkpoints.restore(repo, ref);
      assert.strictEqual(read(repo, "gone.txt"), "a file that will be deleted\n");

      // Nor is a repository that stands there.
      rmSync(join(repo, "gone.txt"));
      write(repo, { "gone.txt/file.txt": "x\n" });
      git(join(repo, "gone.txt"), "init", "-q");
      const nested = yield* Effect.flip(Checkpoints.restore(repo, ref));
      assert.strictEqual(nested.reason, "unsafe_restore");
      assert.strictEqual(read(repo, "gone.txt/file.txt"), "x\n");
      const without = yield* Checkpoints.capture(repo, { id: "without" });
      assert.notInclude(git(repo, "ls-tree", "-r", "--name-only", without.ref), "gone.txt");
      yield* Checkpoints.restore(repo, without.ref);
      assert.strictEqual(read(repo, "gone.txt/file.txt"), "x\n");
    }).pipe(run);
  });

  it.live("leaves excluded paths and nested repositories alone", () => {
    const repo = repository();
    write(repo, { "nested/file.txt": "x\n", "data/kept.txt": "1\n", "src/deep/code.ts": "1\n" });
    git(join(repo, "nested"), "init", "-q");
    const before = untouched(repo);
    return Effect.gen(function* () {
      const { ref, cleanHead } = yield* Checkpoints.capture(repo, {
        id: "partial",
        excludePaths: ["./data/kept.txt", "src/deep/"],
      });
      assert.isFalse(cleanHead);
      assert.notMatch(git(repo, "ls-tree", "-r", "--name-only", ref), /nested|data/);
      write(repo, {
        "nested/file.txt": "y\n",
        "data/kept.txt": "2\n",
        "data/new.txt": "2\n",
        "src/deep/code.ts": "2\n",
      });
      assert.deepStrictEqual(summary(yield* Checkpoints.diff(repo, ref)), {
        "data/new.txt": "untracked",
      });
      yield* Checkpoints.restore(repo, ref);
      assert.strictEqual(read(repo, "nested/file.txt"), "y\n");
      assert.strictEqual(read(repo, "data/kept.txt"), "2\n");
      assert.strictEqual(read(repo, "src/deep/code.ts"), "2\n");
      assert.isFalse(existsSync(join(repo, "data/new.txt")));
      assert.deepStrictEqual(untouched(repo), before);
    }).pipe(run);
  });

  it.live("works without commits, in a linked worktree and in a sparse checkout", () => {
    const unborn = empty();
    write(unborn, { "a.txt": "a\n" });
    const repo = repository();
    const linked = join(temporary("nest-linked-"), "tree");
    git(repo, "worktree", "add", "-q", "-b", "side", linked);
    const sparse = repository();
    git(sparse, "sparse-checkout", "set", "src");
    return Effect.gen(function* () {
      const first = yield* Checkpoints.capture(unborn, { id: "1" });
      assert.isFalse("head" in first);
      assert.isFalse(first.cleanHead);
      write(unborn, { "a.txt": "b\n", "b.txt": "b\n" });
      yield* Checkpoints.restore(unborn, first.ref);
      assert.deepStrictEqual(tree(unborn), { "a.txt": "a\n" });

      const inLinked = yield* Checkpoints.capture(linked, { id: "1" });
      write(linked, { "app.txt": "changed\n", "new.txt": "new\n" });
      yield* Checkpoints.restore(linked, inLinked.ref);
      assert.deepStrictEqual(tree(linked), tree(repo));

      const files = tree(sparse);
      const clean = yield* Checkpoints.capture(sparse, { id: "clean" });
      assert.isTrue(clean.cleanHead);
      write(sparse, { "src/new.txt": "new\n", "outside/new.txt": "new\n" });
      const dirty = yield* Checkpoints.capture(sparse, { id: "dirty" });
      assert.deepStrictEqual(
        (yield* Checkpoints.diff(sparse, clean.ref, dirty.ref)).files.map(({ path }) => path),
        ["outside/new.txt", "src/new.txt"],
      );
      const changed = tree(sparse);
      write(sparse, { "src/new.txt": "newer\n" });
      yield* Checkpoints.restore(sparse, dirty.ref);
      assert.deepStrictEqual(tree(sparse), changed);
      yield* Checkpoints.restore(sparse, clean.ref);
      assert.deepStrictEqual(tree(sparse), files);
    }).pipe(run);
  });

  it.live("compares checkpoints with each other and with the working tree", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const first = yield* Checkpoints.capture(repo, { id: "1" });
      write(repo, { "app.txt": "one\n", "draft.txt": "draft\n" });
      const second = yield* Checkpoints.capture(repo, { id: "2" });
      write(repo, { "draft.txt": "draft\nmore\n", "third.txt": "3\n" });

      const turn = yield* Checkpoints.diff(repo, first.ref, second.ref);
      assert.deepStrictEqual(summary(turn), { "app.txt": "modified", "draft.txt": "added" });
      assert.deepStrictEqual([turn.base, turn.head], [first.commit, second.commit]);
      const since = yield* Checkpoints.diff(repo, second.ref);
      assert.deepStrictEqual(summary(since), { "draft.txt": "modified", "third.txt": "untracked" });
      // An untracked file the checkpoint has is not a deleted one.
      const known = yield* Checkpoints.diff(repo, second.ref, undefined, {
        includeUntracked: false,
        maxPatchBytes: 10,
      });
      assert.deepStrictEqual(summary(known), { "draft.txt": "modified" });
      assert.isTrue(known.truncated);
    }).pipe(run);
  });

  it.live("lists and removes checkpoints, and no other ref", () => {
    const repo = repository();
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* Checkpoints.list(repo), []);
      const one = yield* Checkpoints.capture(repo, { id: "a/1" });
      write(repo, { "app.txt": "changed\n" });
      const two = yield* Checkpoints.capture(repo, { id: "a/2" });
      assert.deepStrictEqual(
        yield* Checkpoints.list(repo),
        [one, two].map(({ id, ref, commit }) => ({ id, ref, commit })),
      );
      yield* Checkpoints.remove(repo, one.ref);
      assert.deepStrictEqual(
        (yield* Checkpoints.list(repo)).map(({ id }) => id),
        ["a/2"],
      );
      for (const ref of [one.ref, "refs/heads/main", "main"]) {
        const error = yield* Effect.flip(Checkpoints.remove(repo, ref));
        assert.deepStrictEqual([error.reason, error.ref], ["missing_checkpoint", ref]);
      }
      assert.strictEqual(git(repo, "branch", "--show-current"), "main");
    }).pipe(run);
  });

  it.live("says why it cannot", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const plain = temporary("nest-plain-");
      for (const attempt of [
        Checkpoints.capture(plain, { id: "1" }),
        Checkpoints.restore(plain, "HEAD"),
        Checkpoints.list(plain),
      ]) {
        const error = yield* Effect.flip(attempt);
        assert.deepStrictEqual([error.reason, error.dir], ["not_a_repo", plain]);
      }
      const ref = Checkpoints.refOf("none");
      for (const attempt of [
        Checkpoints.restore(repo, ref),
        Checkpoints.diff(repo, ref),
        Checkpoints.diff(repo, "HEAD", ref),
      ]) {
        const error = yield* Effect.flip(attempt);
        assert.deepStrictEqual([error.reason, error.ref], ["missing_checkpoint", ref]);
      }
      const named = yield* Effect.flip(Checkpoints.capture(repo, { id: "../heads/main" }));
      assert.strictEqual(named.reason, "git_failed");
    }).pipe(run);
  });
  it.live("never follows a symbolic ref to a branch: capture, restore and remove", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const main = git(repo, "rev-parse", "refs/heads/main");
      const ref = Checkpoints.refOf("planted");
      // An agent with a shell points a checkpoint's ref at the user's branch.
      git(repo, "symbolic-ref", ref, "refs/heads/main");
      write(repo, { "app.txt": "changed\n" });
      const refused = yield* Effect.flip(Checkpoints.restore(repo, ref));
      assert.deepStrictEqual([refused.reason, refused.ref], ["missing_checkpoint", ref]);
      assert.include(String(refused.cause), "symbolic");
      assert.strictEqual(read(repo, "app.txt"), "changed\n");

      // Capturing under that id writes the ref itself, not the branch.
      const captured = yield* Checkpoints.capture(repo, { id: "planted" });
      assert.strictEqual(git(repo, "rev-parse", "refs/heads/main"), main);
      assert.notStrictEqual(captured.commit, main);
      assert.strictEqual(git(repo, "rev-parse", ref), captured.commit);

      // Removing one deletes it alone, never the branch it points to.
      git(repo, "symbolic-ref", ref, "refs/heads/main");
      yield* Checkpoints.remove(repo, ref);
      assert.strictEqual(git(repo, "rev-parse", "refs/heads/main"), main);
      assert.deepStrictEqual(yield* Checkpoints.list(repo), []);

      // Nor is any ref outside the checkpoints' restored.
      for (const other of ["refs/heads/main", "HEAD", main, `${Checkpoints.refOf("")}`]) {
        const error = yield* Effect.flip(Checkpoints.restore(repo, other));
        assert.strictEqual(error.reason, "missing_checkpoint", other);
      }
      assert.strictEqual(read(repo, "app.txt"), "changed\n");
    }).pipe(run);
  });

  it.live("restores only the commit it was captured as, when told it", () => {
    const repo = repository();
    return Effect.gen(function* () {
      const first = yield* Checkpoints.capture(repo, { id: "turn" });
      write(repo, { "app.txt": "second\n" });
      const second = yield* Checkpoints.capture(repo, { id: "other" });
      // The ref is moved to another commit since it was captured.
      git(repo, "update-ref", first.ref, second.commit);
      write(repo, { "app.txt": "now\n" });
      const error = yield* Effect.flip(
        Checkpoints.restore(repo, first.ref, { expectedCommit: first.commit }),
      );
      assert.deepStrictEqual([error.reason, error.ref], ["missing_checkpoint", first.ref]);
      assert.include(String(error.cause), first.commit);
      assert.strictEqual(read(repo, "app.txt"), "now\n");
      yield* Checkpoints.restore(repo, second.ref, { expectedCommit: second.commit });
      assert.strictEqual(read(repo, "app.txt"), "second\n");
    }).pipe(run);
  });

  it.live("lists and removes checkpoints in a bare repository, a mirror", () => {
    const repo = repository();
    const mirror = join(temporary("nest-mirror-"), "repo.git");
    return Effect.gen(function* () {
      const one = yield* Checkpoints.capture(repo, { id: "a/1" });
      git(dirname(mirror), "clone", "-q", "--mirror", repo, mirror);
      assert.deepStrictEqual(yield* Checkpoints.list(mirror), [
        { id: one.id, ref: one.ref, commit: one.commit },
      ]);
      yield* Checkpoints.remove(mirror, one.ref);
      assert.deepStrictEqual(yield* Checkpoints.list(mirror), []);
      const error = yield* Effect.flip(Checkpoints.remove(mirror, one.ref));
      assert.strictEqual(error.reason, "missing_checkpoint");
      // The working tree's own is still there.
      assert.lengthOf(yield* Checkpoints.list(repo), 1);
    }).pipe(run);
  });

  it.live("keeps excluded files out, tracked or not, and never deletes them", () => {
    const repo = repository();
    // A store beside the code, its database tracked by mistake, and its journal not.
    write(repo, { ".nest/nest.db": "db 1\n" });
    git(repo, "add", ".nest/nest.db");
    git(repo, "commit", "-q", "-m", "a database");
    write(repo, {
      ".nest/nest.db": "db 2\n",
      ".nest/nest.db-wal": "wal 2\n",
      ".nest/nest.db-attachments/att_1.bin": "bytes\n",
      "app.txt": "at the checkpoint\n",
    });
    const excludePaths = [".nest/nest.db", ".nest/nest.db-wal", ".nest/nest.db-attachments"];
    return Effect.gen(function* () {
      const { ref, commit } = yield* Checkpoints.capture(repo, { id: "store", excludePaths });
      assert.notMatch(git(repo, "ls-tree", "-r", "--name-only", ref), /nest\.db/);
      write(repo, {
        ".nest/nest.db": "db 3\n",
        ".nest/nest.db-wal": "wal 3\n",
        ".nest/nest.db-attachments/att_2.bin": "more\n",
        "app.txt": "after\n",
      });
      assert.deepStrictEqual(summary(yield* Checkpoints.diff(repo, ref)), {
        "app.txt": "modified",
      });
      yield* Checkpoints.restore(repo, ref, { expectedCommit: commit });
      assert.strictEqual(read(repo, "app.txt"), "at the checkpoint\n");
      assert.strictEqual(read(repo, ".nest/nest.db"), "db 3\n");
      assert.strictEqual(read(repo, ".nest/nest.db-wal"), "wal 3\n");
      assert.strictEqual(read(repo, ".nest/nest.db-attachments/att_1.bin"), "bytes\n");
      assert.strictEqual(read(repo, ".nest/nest.db-attachments/att_2.bin"), "more\n");

      // Left alone where it is excluded now, though the checkpoint has it.
      const older = yield* Checkpoints.capture(repo, { id: "older" });
      write(repo, { "src/deep/code.ts": "kept\n" });
      yield* Checkpoints.restore(repo, older.ref, { excludePaths: ["src"] });
      assert.strictEqual(read(repo, "src/deep/code.ts"), "kept\n");

      // An excluded file in a directory where the checkpoint has a file stays, forced or not.
      rmSync(join(repo, "app.txt"));
      write(repo, { "app.txt/store.db": "a store\n" });
      const error = yield* Effect.flip(
        Checkpoints.restore(repo, older.ref, { force: true, excludePaths: ["app.txt/store.db"] }),
      );
      assert.strictEqual(error.reason, "unsafe_restore");
      assert.include(String(error.cause), "app.txt");
      assert.strictEqual(read(repo, "app.txt/store.db"), "a store\n");
      // Not excluded, forcing it makes way.
      yield* Checkpoints.restore(repo, older.ref, { force: true });
      assert.strictEqual(read(repo, "app.txt"), "at the checkpoint\n");
    }).pipe(run);
  });
});
