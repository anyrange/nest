import type { ComponentProps } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { formatCost, formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface UsageRow {
  readonly id: string;
  /** A model, an agent, a project. */
  readonly name: string;
  /** A harness or a model, for a mark. */
  readonly provider?: string | undefined;
  readonly input: number;
  readonly output: number;
  /** Of the input, what was read from the cache. */
  readonly cached?: number | undefined;
  readonly cost: number;
}

/** Where the tokens and the money went, the costliest first, each with its part of the whole. */
export function UsageBreakdown({
  rows,
  heading = "Model",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  rows: ReadonlyArray<UsageRow>;
  /** What the rows are. */
  heading?: string | undefined;
}) {
  const sorted = rows.toSorted((a, b) => b.cost - a.cost);
  const total = rows.reduce(
    (sum, row) => ({
      input: sum.input + row.input,
      output: sum.output + row.output,
      cost: sum.cost + row.cost,
    }),
    { input: 0, output: 0, cost: 0 },
  );
  const most = sorted[0]?.cost ?? 0;
  const number = "py-2 pl-3 text-right text-muted-foreground tabular-nums";
  return (
    <div data-slot="usage-breakdown" className={cn("@container min-w-0", className)} {...props}>
      <table className="w-full border-collapse text-[13px]">
        <thead className="text-left text-xs text-muted-foreground">
          <tr className="border-b border-border">
            <th className="py-1.5 font-normal">{heading}</th>
            <th className="hidden py-1.5 pl-3 text-right font-normal @sm:table-cell">Input</th>
            <th className="hidden py-1.5 pl-3 text-right font-normal @sm:table-cell">Output</th>
            <th className="py-1.5 pl-3 text-right font-normal">Cost</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => (
            <tr key={row.id} className="border-b border-border/60">
              <th scope="row" className="w-1/2 py-2 text-left font-normal">
                <span className="flex min-w-0 items-center gap-2">
                  {row.provider === undefined ? null : <ProviderIcon of={row.provider} />}
                  <span className="truncate">
                    <ModelName>{row.name}</ModelName>
                  </span>
                </span>
                <span aria-hidden className="mt-1.5 block h-1 rounded-full bg-foreground/6">
                  <span
                    className="block h-full rounded-full bg-primary"
                    style={{ width: `${most === 0 ? 0 : (row.cost / most) * 100}%` }}
                  />
                </span>
              </th>
              <td className={cn(number, "hidden @sm:table-cell")}>
                {formatTokens(row.input)}
                {row.cached === undefined || row.input === 0 ? null : (
                  <span className="block text-xs opacity-80">
                    {Math.round((row.cached / row.input) * 100)}% cached
                  </span>
                )}
              </td>
              <td className={cn(number, "hidden @sm:table-cell")}>{formatTokens(row.output)}</td>
              <td className="py-2 pl-3 text-right tabular-nums">{formatCost(row.cost)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-medium">
            <th scope="row" className="py-2 text-left font-medium">
              Total
            </th>
            <td className="hidden py-2 pl-3 text-right tabular-nums @sm:table-cell">
              {formatTokens(total.input)}
            </td>
            <td className="hidden py-2 pl-3 text-right tabular-nums @sm:table-cell">
              {formatTokens(total.output)}
            </td>
            <td className="py-2 pl-3 text-right tabular-nums">{formatCost(total.cost)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
