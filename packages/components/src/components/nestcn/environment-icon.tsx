import {
  AppWindowIcon,
  CloudIcon,
  GlobeIcon,
  LaptopIcon,
  MonitorIcon,
  ServerIcon,
} from "lucide-react";
import type { ComponentProps } from "react";

const KIND = {
  laptop: LaptopIcon,
  desktop: MonitorIcon,
  server: ServerIcon,
  cloud: CloudIcon,
  browser: GlobeIcon,
  app: AppWindowIcon,
} as const;

export type EnvironmentKind = keyof typeof KIND;

/** What a thread runs on, or what looks at it. */
export function EnvironmentIcon({
  kind = "laptop",
  ...props
}: ComponentProps<"svg"> & { kind?: EnvironmentKind | undefined }) {
  const Icon = KIND[kind];
  return <Icon aria-hidden data-slot="environment-icon" {...props} />;
}
