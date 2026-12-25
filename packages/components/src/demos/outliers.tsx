import { Outliers } from "@/components/nestcn/outliers";

import { outliers } from "./telemetry.ts";

const Slow = () => (
  <Outliers factors={outliers} selected={184} baseline={3900} onFilter={() => {}} />
);

const Nothing = () => <Outliers factors={[]} selected={0} baseline={4084} />;

const Alike = () => <Outliers factors={[]} selected={62} baseline={4022} />;

export default { "What slow calls share": Slow, "No selection": Nothing, "No difference": Alike };
