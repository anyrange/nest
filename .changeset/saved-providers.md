---
"@anyrange/nest": minor
---

Providers a person sets up, kept in the store: `nest.providers.add("claude-work", { kind: "claude", home: "~/.claude-work" })` is a harness by that name, the next time and in every process on the store. Change how one runs (`command`, `home`, `env`), switch it off, order them, hide models and add ones it does not list. A secret variable is kept as a reference: `createNest({ secrets })` reads and writes the values in your keychain or secret manager, and `env:NAME` is a variable of Nest's own process.

With `switchAt: 10`, a run leaves a provider that has 10% of its plan left for the other models of its list.

The catalog has the account a harness is signed in with (for the host alone), what kind it is, and the context window of the models that said theirs. `nest provider` sets providers up in a terminal; over HTTP, `/providers` and `/auth` are there with `manage: true`.

`nest.providers.page()` is all a settings page of providers shows, in one read, and `nest.providers.save(change)` takes any change it makes, as data: they fit nestcn's `providers-settings`. Over HTTP both are `/providers-page`.

`nest.providers.install("codex")` installs a provider's program, or updates it by what installed it. `nest.providers.registry()` lists the agents of the official ACP registry, and `addFromRegistry("opencode")` adds one. In a terminal these are `nest provider install`, `agents` and `add-agent`.
