import { ListState } from "@/components/nestcn/list-state";

const nothing = () => {};

const More = () => <ListState count={20} empty="No runs." onMore={nothing} />;
const Loading = () => <ListState count={0} empty="No runs." loading />;
const Empty = () => <ListState count={0} empty="No runs." />;
const Failed = () => (
  <ListState count={20} empty="No runs." error="The server did not answer." onRetry={nothing} />
);

export default { "More to load": More, Loading, "Nothing there": Empty, Failed };
