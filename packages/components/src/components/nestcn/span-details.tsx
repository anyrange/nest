"use client";

// All there is to know of one span: what went wrong first, then what it cost, and under them what
// it was recorded with.
import { CheckIcon, CircleAlertIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { DataView, toJson } from "@/components/nestcn/data-view";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { RowLink } from "@/components/nestcn/row-link";
import { ScrollBox } from "@/components/nestcn/scroll-box";
import { SpanIcon } from "@/components/nestcn/span-icon";
import { formatCost, formatTokens, plural } from "@/lib/agent-format";
import { formatClock, formatNs, msBetween, spanKind, spanLabel, toEpochMs } from "@/lib/telemetry";
import type { Attributes, SpanDetail } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

/** With more than this many, there is a filter. */
const MANY = 12;

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A value as it can be opened: JSON that was kept as text is read again. */
const opened = (value: unknown): object | undefined => {
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      const read: unknown = JSON.parse(value);
      return typeof read === "object" && read !== null ? read : undefined;
    } catch {
      // Text that only begins as JSON does, or was cut: it is shown as text.
      return undefined;
    }
  }
  return typeof value === "object" && value !== null ? value : undefined;
};

/** Attributes by their names, each value to be copied, and one with more in it to be opened. */
export function AttributeList({
  attributes,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & { attributes: Attributes }) {
  const [query, setQuery] = useState("");
  const all = Object.entries(attributes).toSorted(([one], [other]) => (one < other ? -1 : 1));
  const words = query.trim().toLowerCase();
  const shown =
    words === ""
      ? all
      : all.filter(([key, value]) => `${key} ${toJson(value)}`.toLowerCase().includes(words));
  return (
    <div
      data-slot="attribute-list"
      className={cn("@container min-w-0 text-xs", className)}
      {...props}
    >
      {all.length > MANY ? (
        <input
          type="search"
          aria-label="Filter attributes"
          placeholder={`Filter ${all.length} attributes`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="mb-1.5 h-7 w-full rounded-md bg-muted px-2 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-9 pointer-coarse:text-base"
        />
      ) : null}
      <dl>
        {shown.map(([key, value]) => {
          const inner = opened(value);
          const words = inner === undefined ? (text(value) ?? toJson(value)) : "";
          return (
            <div
              key={key}
              className="group/attribute relative grid min-w-0 gap-x-4 gap-y-0.5 border-b border-border/60 py-1.5 last:border-b-0 @md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
            >
              <dt className="font-mono wrap-anywhere text-muted-foreground">{key}</dt>
              {inner === undefined ? (
                <dd className="min-w-0 pr-7 font-mono">
                  <span className="line-clamp-6 wrap-anywhere whitespace-pre-wrap">
                    {words === "" ? '""' : words}
                  </span>
                  <CopyButton
                    text={words}
                    label={`Copy ${key}`}
                    className="absolute right-0 bottom-0.5 opacity-0 group-hover/attribute:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                  />
                </dd>
              ) : (
                <dd className="min-w-0 @md:col-span-2 @md:pt-1">
                  <DataView
                    value={inner}
                    label={plural(
                      Object.keys(inner).length,
                      Array.isArray(inner) ? "item" : "field",
                    )}
                    openTo={2}
                  />
                </dd>
              )}
            </div>
          );
        })}
      </dl>
      {shown.length === 0 ? (
        <p className="py-1.5 text-muted-foreground">
          {all.length === 0 ? "None were recorded." : "None match."}
        </p>
      ) : null}
    </div>
  );
}

const Section = ({
  title,
  count,
  defaultOpen = false,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly defaultOpen?: boolean;
  readonly children: ReactNode;
}) => (
  <Fold defaultOpen={defaultOpen} className="min-w-0 border-t border-border py-1">
    <FoldTrigger className="h-8 w-full pointer-coarse:h-10">
      <FoldChevron />
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
    </FoldTrigger>
    <FoldContent className="pb-2 pl-5">{children}</FoldContent>
  </Fold>
);

const Fact = ({
  label,
  whole = false,
  children,
}: {
  readonly label: string;
  /** Goes on in a second line rather than be cut off. */
  readonly whole?: boolean;
  readonly children: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className={cn("min-w-0 tabular-nums", !whole && "truncate")} title={text(children)}>
      {children}
    </dd>
  </div>
);

export function SpanDetails({
  span,
  traceStartNs,
  hrefOfLink,
  onOpenLink,
  actions,
  className,
  ...props
}: Omit<ComponentProps<"section">, "children"> & {
  span: SpanDetail;
  /** When its trace began: the span's own start is told from it. */
  traceStartNs?: string | undefined;
  /** Where the trace of a link is. */
  hrefOfLink?: ((link: SpanDetail["links"][number]) => string) | undefined;
  onOpenLink?: ((link: SpanDetail["links"][number]) => void) | undefined;
  /** Buttons beside the name: close, open its run. */
  actions?: ReactNode;
}) {
  const failed = span.status === "error";
  const thrown = span.events.findLast(({ name }) => name === "exception")?.attributes;
  const type = text(thrown?.["exception.type"]) ?? text(span.attributes["error.type"]);
  const message = text(thrown?.["exception.message"]) ?? span.statusMessage;
  const stack =
    text(thrown?.["exception.stacktrace"]) ?? text(span.attributes["exception.stacktrace"]);
  const label = spanLabel(span);
  const { inputTokens, outputTokens, cachedTokens, cost } = span;
  return (
    <section
      aria-label={label}
      data-slot="span-details"
      className={cn("@container min-w-0 text-[13px]", className)}
      {...props}
    >
      <header className="flex min-w-0 items-start gap-2 pb-3">
        <SpanIcon kind={spanKind(span)} className="mt-[3px]" />
        <div className="min-w-0 flex-1">
          <h3 className="leading-5 font-medium wrap-anywhere">{label}</h3>
          <p className="truncate text-xs text-muted-foreground">
            {label === span.name ? span.service : `${span.name} in ${span.service}`}
          </p>
        </div>
        {actions}
      </header>

      {failed ? (
        <div className="mb-3 min-w-0 rounded-lg bg-destructive/8 px-3 py-2.5">
          <p className="flex min-w-0 items-start gap-2 font-medium">
            <CircleAlertIcon
              aria-label="Error"
              role="img"
              className="mt-[3px] size-3.5 shrink-0 text-destructive"
            />
            <span className="min-w-0 flex-1 wrap-anywhere">
              {[type, message].filter((part) => part !== undefined).join(": ") ||
                "It failed, and did not say why"}
            </span>
            {stack === undefined ? null : (
              <CopyButton text={stack} label="Copy stack" className="-my-0.5 -mr-1" />
            )}
          </p>
          {stack === undefined ? null : (
            <ScrollBox className="mt-2 max-h-56">
              <pre className="font-mono text-xs leading-5 text-muted-foreground">{stack}</pre>
            </ScrollBox>
          )}
        </div>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 pb-3 @sm:grid-cols-3 @xl:grid-cols-4">
        <Fact label="Status">
          {failed ? (
            "Error"
          ) : span.durationNs === undefined ? (
            <span className="text-live-foreground">Running</span>
          ) : (
            <span className="flex items-center gap-1">
              <CheckIcon aria-hidden className="size-3.5 text-success-foreground" />
              OK
            </span>
          )}
        </Fact>
        {span.durationNs === undefined ? null : (
          <Fact label="Duration">{formatNs(span.durationNs)}</Fact>
        )}
        <Fact label="Started" whole>
          <time dateTime={new Date(toEpochMs(span.startNs)).toISOString()}>
            {formatClock(span.startNs)}
          </time>
          {traceStartNs === undefined || traceStartNs === span.startNs ? null : (
            <span className="text-muted-foreground">
              {" "}
              +{formatNs(msBetween(traceStartNs, span.startNs) * 1e6)}
            </span>
          )}
        </Fact>
        {cost === undefined ? null : <Fact label="Cost">{formatCost(cost)}</Fact>}
        {inputTokens === undefined ? null : (
          <Fact label="Input tokens">
            {formatTokens(inputTokens)}
            {cachedTokens === undefined || inputTokens === 0 ? null : (
              <span className="text-muted-foreground">
                {" "}
                {Math.round((cachedTokens / inputTokens) * 100)}% cached
              </span>
            )}
          </Fact>
        )}
        {outputTokens === undefined ? null : (
          <Fact label="Output tokens">{formatTokens(outputTokens)}</Fact>
        )}
        {span.model === undefined || span.model === label ? null : (
          <Fact label="Model">{span.model}</Fact>
        )}
        {span.provider === undefined ? null : <Fact label="Provider">{span.provider}</Fact>}
        {span.user === undefined ? null : <Fact label="User">{span.user}</Fact>}
      </dl>

      <Section title="Attributes" count={Object.keys(span.attributes).length} defaultOpen>
        <AttributeList attributes={span.attributes} />
      </Section>
      {span.events.length === 0 ? null : (
        <Section title="Events" count={span.events.length} defaultOpen={!failed}>
          <ol className="flex flex-col gap-2">
            {span.events.map((event, index) => (
              <li key={`${event.timeNs}:${index}`} className="min-w-0">
                <p className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 truncate">{event.name}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                    +{formatNs(msBetween(span.startNs, event.timeNs) * 1e6)}
                  </span>
                </p>
                {Object.keys(event.attributes).length === 0 ? null : (
                  <AttributeList attributes={event.attributes} className="pl-3" />
                )}
              </li>
            ))}
          </ol>
        </Section>
      )}
      {span.links.length === 0 ? null : (
        <Section title="Links" count={span.links.length} defaultOpen>
          <ul className="flex flex-col gap-2">
            {span.links.map((link) => (
              <li key={`${link.traceId}:${link.spanId}`} className="min-w-0">
                {hrefOfLink === undefined && onOpenLink === undefined ? (
                  <code className="block truncate font-mono text-xs">{link.traceId}</code>
                ) : (
                  <RowLink
                    href={hrefOfLink?.(link)}
                    onPress={onOpenLink === undefined ? undefined : () => onOpenLink(link)}
                    className="block max-w-full truncate rounded-sm font-mono text-xs underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    {link.traceId}
                  </RowLink>
                )}
                {Object.keys(link.attributes).length === 0 ? null : (
                  <AttributeList attributes={link.attributes} className="pl-3" />
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Resource" count={Object.keys(span.resource).length}>
        <AttributeList attributes={span.resource} />
      </Section>
    </section>
  );
}
