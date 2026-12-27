// Times, sizes and counts, in the few characters a transcript has for them.

/** "840ms", "4.2s", "41s", "1m 18s", "2h 5m". */
export const formatDuration = (ms: number): string => {
  const whole = Math.max(0, Math.round(ms));
  if (whole < 1000) {
    return `${whole}ms`;
  }
  const seconds = whole / 1000;
  if (seconds < 9.95) {
    return `${seconds.toFixed(1)}s`;
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const minutes = Math.floor(rounded / 60);
  if (minutes < 60) {
    const rest = rounded % 60;
    return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  }
  return hours % 24 === 0
    ? `${Math.floor(hours / 24)}d`
    : `${Math.floor(hours / 24)}d ${hours % 24}h`;
};

/** A clock that ticks by the second: "4s", "1m 12s". No tenths, so it does not flicker. */
export const formatElapsed = (ms: number): string =>
  ms < 60_000
    ? `${Math.floor(Math.max(0, ms) / 1000)}s`
    : formatDuration(Math.floor(ms / 1000) * 1000);

/** "now", "4m", "3h", "2d", then a date. */
export const formatAgo = (at: number, now: number): string => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) {
    return "now";
  }
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.round(hours / 24);
  return days < 7
    ? `${days}d`
    : new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** "840", "12.4k", "200k", "1.2M". */
export const formatTokens = (count: number): string => {
  if (count < 1000) {
    return String(Math.round(count));
  }
  // The unit is chosen after rounding, so 999,950 is "1M" and not "1000k".
  const [value, unit] =
    count < 999_500
      ? [count / 1000, "k"]
      : count < 999_500_000
        ? [count / 1_000_000, "M"]
        : [count / 1_000_000_000, "B"];
  return `${value < 100 ? Number(value.toFixed(1)) : Math.round(value)}${unit}`;
};

/** "$0.004", "$0.25", "$12.40". */
export const formatCost = (dollars: number): string =>
  dollars > 0 && dollars < 0.01
    ? dollars < 0.001
      ? "<$0.001"
      : `$${dollars.toFixed(3)}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "1 file", "3 files". */
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const dirname = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

export interface ActivityCall {
  /** ACP's tool kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`. */
  readonly kind: string;
  /** The file or command it was about. */
  readonly target?: string | undefined;
  readonly status?: "running" | "completed" | "failed" | undefined;
}

interface Files {
  readonly named: Set<string>;
  /** Calls that did not say which file. */
  unnamed: number;
}

const add = (files: Files, target: string | undefined) => {
  if (target === undefined) {
    files.unnamed++;
  } else {
    files.named.add(target);
  }
};

const files = ({ named, unnamed }: Files, verb: string) => {
  const count = named.size + unnamed;
  if (count === 0) {
    return undefined;
  }
  if (unnamed === 0 && count <= 2) {
    return `${verb} ${[...named].map(basename).join(" and ")}`;
  }
  return count === 1 ? `${verb} a file` : `${verb} ${plural(count, "file")}`;
};

/** The sentence. A file read twice is one file; past two, names give way to a count. */
export const summarizeActivity = (calls: ReadonlyArray<ActivityCall>): string => {
  const read: Files = { named: new Set(), unnamed: 0 };
  const edited: Files = { named: new Set(), unnamed: 0 };
  const ran: Array<string> = [];
  let searches = 0;
  let pages = 0;
  let others = 0;
  for (const { kind, target } of calls) {
    switch (kind) {
      case "read":
        add(read, target);
        break;
      case "edit":
      case "delete":
      case "move":
        add(edited, target);
        break;
      case "execute":
        ran.push(target ?? "a command");
        break;
      case "search":
        searches++;
        break;
      case "fetch":
        pages++;
        break;
      default:
        others++;
    }
  }
  const [command = ""] = ran;
  const parts = [
    files(read, "read"),
    searches === 0 ? undefined : searches === 1 ? "searched once" : `searched ${searches} times`,
    ran.length === 0
      ? undefined
      : ran.length === 1 && command.length <= 40
        ? `ran ${command}`
        : `ran ${plural(ran.length, "command")}`,
    pages === 0 ? undefined : `opened ${plural(pages, "page")}`,
    files(edited, "edited"),
    others === 0 ? undefined : `used ${plural(others, "tool")}`,
  ].filter((part) => part !== undefined);
  const sentence =
    parts.length < 2
      ? (parts[0] ?? "worked")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
};
