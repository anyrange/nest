import { EnvironmentIcon } from "@/components/nestcn/environment-icon";

const kinds = ["laptop", "desktop", "server", "cloud", "browser", "app"] as const;

const All = () => (
  <ul className="flex flex-wrap gap-6 text-xs text-muted-foreground">
    {kinds.map((kind) => (
      <li key={kind} className="flex items-center gap-2">
        <EnvironmentIcon kind={kind} className="size-4 text-foreground" />
        {kind}
      </li>
    ))}
  </ul>
);

export default { "Each kind": All };
