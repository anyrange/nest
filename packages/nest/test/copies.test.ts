// Two copies of the package in one process, as a bundler that compiles a server in layers makes them,
// or a package with a Nest of its own: a value one makes is taken by the other.
import { assert, describe, it } from "vite-plus/test";
import * as Effect from "effect/Effect";

import * as Harness from "@nest/core/Harness";
import * as Observability from "@nest/core/Observability";

/** Loads a module of the core again, as another copy of it. */
const again = async <M>(file: string, _as: M): Promise<M> =>
  (await import(/* @vite-ignore */ `../../core/src/${file}?copy`)) as M;

describe("two copies of the package", () => {
  it("take each other's harnesses", async () => {
    const other = await again("Harness.ts", Harness);
    assert.notStrictEqual(other.define, Harness.define);
    const build = Effect.die("not built");
    const definition = other.define(build);
    assert.isTrue(Harness.isDefinition(definition));
    assert.strictEqual(Harness.build(definition), build);
    assert.isFalse(
      Harness.isDefinition({ "~nest/Harness/Definition": "~nest/Harness/Definition" }),
    );
  });

  it("take each other's telemetry", async () => {
    const other = await again("Observability.ts", Observability);
    assert.notStrictEqual(other.make, Observability.make);
    const backend = () => Effect.die("not opened");
    const made = Observability.backendOf(other.make("store", backend));
    assert.deepStrictEqual(made, { kind: "store", backend });
  });
});
