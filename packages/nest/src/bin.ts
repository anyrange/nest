#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import packageJson from "../package.json" with { type: "json" };
import { cli } from "./cli.ts";

Command.run(cli, { version: packageJson.version }).pipe(
  Effect.provide(NodeServices.layer),
  // The commands print their own errors.
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
