// The site's deployment: https://nestcn.anyranges.workers.dev, a Cloudflare Worker that is the
// files `build:site` writes (the pages, and the registry under `/r/`) and no code. `pnpm run deploy` deploys it. State lives in the
// Cloudflare account (`Cloudflare.state()`), so every maintainer's machine sees the same one.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "Nestcn",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const site = yield* Cloudflare.Website.StaticSite("Site", {
      name: "nestcn",
      command: "pnpm run build:site",
      outdir: "dist/client",
      assets: { notFoundHandling: "404-page" },
      dev: { command: "pnpm exec vp dev --port 5199" },
    });
    return { url: site.url };
  }),
);
