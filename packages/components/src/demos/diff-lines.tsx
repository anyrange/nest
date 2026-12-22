import { DiffStat, PlainDiffLines } from "@/components/nestcn/diff-lines";
import { diffTexts } from "@/lib/patch";

const { lines } = diffTexts(
  'const name = "v2";\nconst ref = yield* git.resolve(name);\nreturn ref;',
  'const name = "v2";\nconst ref = yield* git.resolve(`refs/heads/${name}`);\nreturn ref;',
);

const Marked = () => (
  <PlainDiffLines lines={lines} marked={[2]} className="rounded-lg border border-border py-1" />
);

const Stat = () => <DiffStat additions={12} deletions={3} />;

export default { "A line marked": Marked, "The size of a change": Stat };
