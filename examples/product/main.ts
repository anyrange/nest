// A product on Nest, in the shape of a chat app's backend: no agents and no config. It lists what
// this machine can run (each harness, its models and their efforts), lets the user pick a model
// and an effort, sends the message, and streams the reply as it comes.
//
//   node main.ts                                                the models, as a picker would list them
//   node main.ts claude/claude-haiku-5-5 "Name three rivers"  a reply, streamed
//   node main.ts claude/claude-opus-5-5 high "Plan a trip"   with an effort
import { createNest } from "nest";
import type { CatalogEntry, Nest, NestOptions } from "nest";

/** A model as a picker shows it: its ref, its label, and the efforts it takes. */
export interface Choice {
  readonly ref: string;
  readonly label: string;
  readonly efforts: ReadonlyArray<string>;
  readonly isDefault: boolean;
}

/** The models of every harness that can run here, from the catalog. */
export const choices = (entries: ReadonlyArray<CatalogEntry>): Array<Choice> =>
  entries
    .filter((entry) => entry.available)
    .flatMap((entry) =>
      entry.models.map((model) => ({
        ref: `${entry.name}/${model.id}`,
        label: `${entry.label}: ${model.label}`,
        efforts:
          model.options.find((option) => option.id === "effort")?.values.map((value) => value.id) ??
          [],
        isDefault: model.id === entry.defaultModel,
      })),
    );

/**
 * Sends `message` to the chosen model with Nest's own agent, writes the reply as it comes, and
 * returns the run's end. A reader that starts after the model has spoken gets the whole text at
 * the end instead.
 */
export const chat = async (
  nest: Nest,
  choice: { readonly model: string; readonly effort?: string | undefined },
  message: string,
  write: (text: string) => void,
) => {
  const run = await nest.dispatch({
    message,
    model: choice.model,
    ...(choice.effort === undefined ? {} : { options: { effort: choice.effort } }),
  });
  let streamed = false;
  for await (const { event } of run.events()) {
    if (event.type === "message.delta") {
      streamed = true;
      write(String(event["text"]));
    }
  }
  const settled = await run.wait();
  if (settled.status === "succeeded" && !streamed) {
    write(settled.text ?? "");
  }
  return settled;
};

export const start = (options: NestOptions = {}) => createNest(options);

if (import.meta.filename === process.argv[1]) {
  const nest = await start();
  try {
    const [model, ...rest] = process.argv.slice(2);
    if (model === undefined) {
      for (const choice of choices(await nest.catalog())) {
        const efforts = choice.efforts.length === 0 ? "" : `  [${choice.efforts.join(" ")}]`;
        console.log(`${choice.isDefault ? "*" : " "} ${choice.ref}  ${choice.label}${efforts}`);
      }
    } else {
      const effortGiven = rest.length > 1;
      const settled = await chat(
        nest,
        { model, ...(effortGiven ? { effort: rest[0] } : {}) },
        (effortGiven ? rest.slice(1) : rest).join(" "),
        (text) => process.stdout.write(text),
      );
      process.stdout.write("\n");
      if (settled.status !== "succeeded") {
        console.error(settled.status === "failed" ? settled.message : settled.status);
        process.exitCode = 1;
      }
    }
  } finally {
    await nest.close();
  }
}
