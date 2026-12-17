# Product example

The shape of a product built on Nest, such as a chat app's backend, in `main.ts`: no agents, no
config, no Effect. It

- lists what this machine can run, from `nest.catalog()`: each available harness's models,
  with the efforts each takes, as a model picker would show them;
- sends a message to the model and effort the user picked, with Nest's own agent
  (`nest.dispatch({ message, model, options: { effort } })`);
- streams the reply from the run's events (`message.delta`) as it comes.

```sh
node examples/product/main.ts
node examples/product/main.ts claude/claude-haiku-5-5 "Name three rivers"
node examples/product/main.ts claude/claude-opus-5-5 high "Plan a weekend in Lisbon"
```

The first lists the models, a `*` before each harness's default. A model the catalog knows its
harness lacks, or an effort the model does not take, is refused before anything runs, with
what there is. `test/main.test.ts` runs the same code on a scripted harness in Claude Code's
place, with no login.
