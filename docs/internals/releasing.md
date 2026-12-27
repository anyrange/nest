# Releasing

`packages/nest` is published to npm as [`@anyrange/nest`](https://www.npmjs.com/package/@anyrange/nest) using [Changesets](https://github.com/changesets/changesets). Workspace examples are private and never published.

## Adding a changeset

User-facing changes require a changeset file under `.changeset/`:

```sh
pnpm changeset
```

Choose the semver bump (`patch`, `minor`, `major`) and write a short changelog entry. Docs, tests, and internal refactors do not need a changeset.

## Release workflow

`Release` is a job of the one workflow, [`release.yml`](../../.github/workflows/release.yml). It runs on every push to `main` once the `Check` job (Node 22: typecheck, lint) and the three `Test` jobs (a third of the test files each) pass:

1. If `.changeset/` contains pending changesets, it opens or updates a `chore: version packages` PR that bumps `packages/nest/package.json` and updates `packages/nest/CHANGELOG.md`.
2. When that PR is merged, the workflow builds and publishes the new version to npm (with provenance), creates the git tag `@anyrange/nest@<version>`, and creates a GitHub release. A tag or a release that is missing for a published version (a push that failed) is made by the next run.

It runs [`changesets/action`](https://github.com/changesets/action). npm authenticates the workflow by [trusted publishing](https://docs.npmjs.com/trusted-publishers): the package's trusted publisher is `anyrange/nest`, workflow `release.yml`, allowed to publish. No npm token is stored anywhere. npm reviews each new version before it is installable, which takes a few minutes after the workflow finishes. A push in that time publishes nothing: `scripts/release.ts` skips a version that has its tag. The repository's Actions settings must allow GitHub Actions to create pull requests.

To release manually without the version PR:

```sh
pnpm run version
git add -A && git commit -m "chore: version packages"
git push origin main
```

## Build output

Node does not strip TypeScript types inside `node_modules`, and the implementation is in private `@nest/*` workspace packages that no registry has. So `prepack` bundles `packages/nest/src/` to `dist/` with `vp pack` (configured in `packages/nest/vite.config.ts`): the private packages' code and declarations go into the bundle, `effect` and `@effect/platform-node`, dependencies held to one minor version (Nest uses modules Effect marks unstable), stay imports, and four scripts are copied beside the code: the two the harnesses start as processes (`mcp-bridge.js`, `pi-extension.js`) and the two a machine is set up with over SSH (`machine-find-node.sh`, `machine-up.js`). It then puts `LICENSE` and `README.md`, its links made links to GitHub (`scripts/package-readme.ts`), into `packages/nest/`. `publishConfig` points published `exports` and `bin` at `dist/` while local workspace development runs directly against `src/`.

The build ends with `scripts/check-dist.ts`, which fails if anything in `dist/` still imports `@nest/*`. That happens when a declaration is inferred across packages (TypeScript names the type by the package that re-exports it); the fix is an explicit type on that value. It also fails if `nest/schemas` or `nest/remote`, which load in a browser, import anything but `effect`.

Inspect the published tarball locally:

```sh
cd packages/nest && pnpm pack
```
