---
"@anyrange/nest": minor
---

More of a provider can be set up, by `nest.providers`, its page, HTTP, `connectNest` and `nest provider`:

- `color`, an accent (`#rrggbb`), and `modelOrder`, the order of its models in the catalog and the page, for every provider.
- `args` for Claude Code and Codex too, given to the program itself (`launchArgs` of `claude()` and `codex()`). Flags that a run or Nest decides are refused.
- `accountHome` for Codex (`accountHomeDir` of `codex()`): a home for one account's sign-in that shares its sessions, config and all else with `home`.
- `signInMethod` for Antigravity: `google`, `gemini-api-key` or `agent-platform`.

`kinds()` has the words of each kind's settings (`form`), and a kind of your own may `check` them. The page says what it `takes` of every provider and when all were last asked (`checkedAt`). An account's `plan` is now its name, `ChatGPT Plus` where it was `plus`.
