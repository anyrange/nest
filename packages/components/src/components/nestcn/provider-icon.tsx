// Whose agent it is, and how it goes: the provider's icon with a dot on its corner.
import { BotIcon } from "lucide-react";
import { useId } from "react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type AgentStatus = "running" | "waiting" | "queued" | "done" | "failed" | "stopped";

const STATUS: Readonly<Record<AgentStatus, { readonly label: string; readonly dot: string }>> = {
  running: { label: "Working", dot: "bg-live" },
  waiting: { label: "Waiting for you", dot: "bg-warning" },
  queued: { label: "Queued", dot: "bg-muted-foreground/50" },
  done: { label: "Done", dot: "bg-success" },
  failed: { label: "Failed", dot: "bg-destructive" },
  stopped: { label: "Stopped", dot: "bg-muted-foreground/50" },
};

/** What a status is called. */
export const statusLabel = (status: AgentStatus): string => STATUS[status].label;

// The icons come from svgl.app, and Pi's from pi.dev. Antigravity's blurred colors are a gradient
// here, which looks the same at this size.
const ClaudeIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 256 257" {...props}>
    <path
      fill="#D97757"
      d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z"
    />
  </svg>
);

const OpenAiIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="100 100 411 411" {...props}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      fill="currentColor"
      d="M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z"
    />
  </svg>
);

const PiIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="165.29 165.29 469.43 469.43" {...props}>
    <path fill="#f09082" d="M165.29 165.29h352.07V400H400V282.65H165.29Z" />
    <path fill="#4d9abf" d="M165.29 282.65h117.36V400H400v117.36H282.65v117.36H165.29Z" />
    <path fill="#f1be58" d="M517.36 400h117.36v234.72H517.36Z" />
  </svg>
);

const AntigravityIcon = (props: ComponentProps<"svg">) => {
  const id = useId();
  return (
    <svg viewBox="0 0 16 15" {...props}>
      <defs>
        <linearGradient id={id} x1="0.6" y1="0" x2="0.4" y2="1">
          <stop offset="0.05" stopColor="#fc5a3d" />
          <stop offset="0.3" stopColor="#fbbc04" />
          <stop offset="0.5" stopColor="#27b36a" />
          <stop offset="0.72" stopColor="#3186ff" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${id})`}
        d="M14.0777 13.984C14.945 14.6345 16.2458 14.2008 15.0533 13.0084C11.476 9.53949 12.2349 0 7.79033 0C3.34579 0 4.10461 9.53949 0.527295 13.0084C-0.773543 14.3092 0.635692 14.6345 1.50293 13.984C4.86344 11.7076 4.64663 7.69664 7.79033 7.69664C10.934 7.69664 10.7172 11.7076 14.0777 13.984Z"
      />
    </svg>
  );
};

const GeminiIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 296 298" {...props}>
    <path
      fill="#3186ff"
      d="M141.201 4.886c2.282-6.17 11.042-6.071 13.184.148l5.985 17.37a184.004 184.004 0 0 0 111.257 113.049l19.304 6.997c6.143 2.227 6.156 10.91.02 13.155l-19.35 7.082a184.001 184.001 0 0 0-109.495 109.385l-7.573 20.629c-2.241 6.105-10.869 6.121-13.133.025l-7.908-21.296a184 184 0 0 0-109.02-108.658l-19.698-7.239c-6.102-2.243-6.118-10.867-.025-13.132l20.083-7.467A183.998 183.998 0 0 0 133.291 26.28l7.91-21.394Z"
    />
  </svg>
);

const OpenCodeIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="96 96 320 320" fill="currentColor" {...props}>
    <path opacity="0.35" d="M320 224V352H192V224H320Z" />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
    />
  </svg>
);

const GrokIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 1024 1024" fill="currentColor" {...props}>
    <path d="M395.479 633.828L735.91 381.105C752.599 368.715 776.454 373.548 784.406 392.792C826.26 494.285 807.561 616.253 724.288 699.996C641.016 783.739 525.151 802.104 419.247 760.277L303.556 814.143C469.49 928.202 670.987 899.995 796.901 773.282C896.776 672.843 927.708 535.937 898.785 412.476L899.047 412.739C857.105 231.37 909.358 158.874 1016.4 10.6326C1018.93 7.11771 1021.47 3.60279 1024 0L883.144 141.651V141.212L395.392 633.916" />
    <path d="M325.226 695.251C206.128 580.84 226.662 403.776 328.285 301.668C403.431 226.097 526.549 195.254 634.026 240.596L749.454 186.994C728.657 171.88 702.007 155.623 671.424 144.2C533.19 86.9942 367.693 115.465 255.323 228.382C147.234 337.081 113.244 504.215 171.613 646.833C215.216 753.423 143.739 828.818 71.7385 904.916C46.2237 931.893 20.6216 958.87 0 987.429L325.139 695.339" />
  </svg>
);

const CursorIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 466.73 532.09" fill="currentColor" {...props}>
    <path d="M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z" />
  </svg>
);

const MetaIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 256 171" fill="#0081fb" {...props}>
    <path d="M27.651 112.136c0 9.775 2.146 17.28 4.95 21.82 3.677 5.947 9.16 8.466 14.751 8.466 7.211 0 13.808-1.79 26.52-19.372 10.185-14.092 22.186-33.874 30.26-46.275l13.675-21.01c9.499-14.591 20.493-30.811 33.1-41.806C161.196 4.985 172.298 0 183.47 0c18.758 0 36.625 10.87 50.3 31.257C248.735 53.584 256 81.707 256 110.729c0 17.253-3.4 29.93-9.187 39.946-5.591 9.686-16.488 19.363-34.818 19.363v-27.616c15.695 0 19.612-14.422 19.612-30.927 0-23.52-5.484-49.623-17.564-68.273-8.574-13.23-19.684-21.313-31.907-21.313-13.22 0-23.859 9.97-35.815 27.75-6.356 9.445-12.882 20.956-20.208 33.944l-8.066 14.289c-16.203 28.728-20.307 35.271-28.408 46.07-14.2 18.91-26.324 26.076-42.287 26.076-18.935 0-30.91-8.2-38.325-20.556C2.973 139.413 0 126.202 0 111.148l27.651.988Z" />
    <path d="M21.802 33.206C34.48 13.666 52.774 0 73.757 0 85.91 0 97.99 3.597 110.605 13.897c13.798 11.261 28.505 29.805 46.853 60.368l6.58 10.967c15.881 26.459 24.917 40.07 30.205 46.49 6.802 8.243 11.565 10.7 17.752 10.7 15.695 0 19.612-14.422 19.612-30.927l24.393-.766c0 17.253-3.4 29.93-9.187 39.946-5.591 9.686-16.488 19.363-34.818 19.363-11.395 0-21.49-2.475-32.654-13.007-8.582-8.083-18.615-22.443-26.334-35.352l-22.96-38.352C118.528 64.08 107.96 49.73 101.845 43.23c-6.578-6.988-15.036-15.428-28.532-15.428-10.923 0-20.2 7.666-27.963 19.39L21.802 33.206Z" />
    <path d="M73.312 27.802c-10.923 0-20.2 7.666-27.963 19.39-10.976 16.568-17.698 41.245-17.698 64.944 0 9.775 2.146 17.28 4.95 21.82L9.027 149.482C2.973 139.413 0 126.202 0 111.148 0 83.772 7.514 55.24 21.802 33.206 34.48 13.666 52.774 0 73.757 0l-.445 27.802Z" />
  </svg>
);

const KiroIcon = (props: ComponentProps<"svg">) => (
  <svg viewBox="0 0 24 24" {...props}>
    <rect width="24" height="24" rx="5.2" fill="#9046ff" />
    <path
      fill="#fff"
      fillRule="evenodd"
      d="M7.97 16.38c-1.64 3.64 1.86 4.55 4.44 2.42.76 2.39 3.61.6 4.63-1.25a13 13 0 0 0 1.11-9.1c-1.6-5.86-9.6-5.87-10.97.03-.33 1.03-.33 2.2-.51 3.42-.1.61-.16 1-.4 1.65-.13.38-.32.7-.61 1.26-.46.86-.27 2.53 2.1 1.66l.22-.1zM12.72 10.99c-.65 0-.75-.79-.75-1.26q0-.63.21-.97a.6.6 0 0 1 .54-.28q.35 0 .57.29.24.34.24.96c0 .79-.3 1.25-.8 1.25m2.7 0c-.65 0-.75-.79-.75-1.26q0-.63.22-.97a.6.6 0 0 1 .53-.28q.35 0 .57.29.24.34.24.96c0 .79-.3 1.25-.8 1.25"
    />
  </svg>
);

/** Each icon, and the harnesses, providers and models it stands for. */
const ICONS = [
  [/^(?:claude|anthropic)\b/, ClaudeIcon],
  [/^(?:codex|openai|gpt)\b/, OpenAiIcon],
  [/^pi\b/, PiIcon],
  [/^(?:antigravity|agy)\b/, AntigravityIcon],
  [/^(?:gemini|google)\b/, GeminiIcon],
  [/^opencode\b/, OpenCodeIcon],
  [/^(?:grok|xai)\b/, GrokIcon],
  [/^cursor\b/, CursorIcon],
  [/^(?:muse|meta|llama)\b/, MetaIcon],
  [/^kiro\b/, KiroIcon],
] as const;

/**
 * The icon of an agent's or a model's provider. It takes a harness (`claude`, `antigravity`), a
 * model's id, or both (`claude/claude-opus-5-6`); a robot for any other.
 */
export function ProviderIcon({
  of,
  src,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "ref"> & {
  of?: string | undefined;
  /** An image for one that has no icon here: a shape, drawn in the text's color. */
  src?: string | undefined;
}) {
  const name = (of ?? "").toLowerCase();
  const shared = { "aria-hidden": true, className: cn("size-4 shrink-0", className), ...props };
  const Icon = ICONS.find(([pattern]) => pattern.test(name))?.[1];
  if (Icon !== undefined) {
    return <Icon {...shared} />;
  }
  if (src !== undefined) {
    const image = `url(${JSON.stringify(src)})`;
    return (
      <span
        aria-hidden
        className={cn("inline-block size-4 shrink-0 bg-current", className)}
        style={{ mask: `${image} center / contain no-repeat` }}
      />
    );
  }
  return <BotIcon {...shared} className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/**
 * An icon with the color its provider is told apart by, as a dot on its corner. With no color it
 * is the icon alone.
 */
export function AccentIcon({
  color,
  children,
  className,
  ...props
}: ComponentProps<"span"> & {
  /** `#rrggbb`. */
  color: string | undefined;
}) {
  return color === undefined ? (
    children
  ) : (
    <span
      data-slot="accent-icon"
      className={cn("relative inline-grid shrink-0 place-items-center", className)}
      {...props}
    >
      {children}
      <span
        aria-hidden
        // The ring is the ground it stands on: set `--icon-ground` where that is not a card.
        className="absolute -right-1 -bottom-1 size-2 rounded-full ring-2 ring-(--icon-ground,var(--card)) forced-color-adjust-none"
        style={{ backgroundColor: color }}
      />
    </span>
  );
}

/**
 * A model's name beside its provider's icon, less what the icon already says: "6.3 Astra" for
 * "GPT-6.3 Astra". A screen reader, which has no icon, reads all of it.
 */
export function ModelName({ children: name }: { readonly children: string }) {
  const [, provider, rest] = /^((?:GPT|Claude)[- ])(.+)$/i.exec(name) ?? [];
  return provider === undefined || rest === undefined ? (
    name
  ) : (
    <>
      <span className="sr-only">{provider}</span>
      {rest}
    </>
  );
}

export function StatusDot({
  status,
  className,
  ...props
}: ComponentProps<"span"> & { status: AgentStatus }) {
  return (
    <span
      role="img"
      aria-label={statusLabel(status)}
      data-slot="status-dot"
      className={cn(
        "relative inline-flex size-2 shrink-0 rounded-full",
        STATUS[status].dot,
        className,
      )}
      {...props}
    >
      {status === "running" ? (
        <span className="absolute inset-0 animate-ping rounded-full bg-live opacity-60 [animation-duration:2s] motion-reduce:hidden" />
      ) : null}
    </span>
  );
}

export function AgentIcon({
  of,
  status,
  icon,
  className,
  ...props
}: ComponentProps<"span"> & {
  /** A harness or a model: see `ProviderIcon`. */
  of?: string | undefined;
  status?: AgentStatus | undefined;
  /** In place of the provider's icon. */
  icon?: ReactNode;
}) {
  return (
    <span
      data-slot="agent-icon"
      className={cn("relative inline-flex size-4 shrink-0 items-center justify-center", className)}
      {...props}
    >
      {icon ?? <ProviderIcon of={of} className="size-full" />}
      {status === undefined ? null : (
        <StatusDot
          status={status}
          // The ring is the ground it stands on: set `--icon-ground` where that is not the page.
          className="absolute -right-1 -bottom-0.5 ring-2 ring-(--icon-ground,var(--background))"
        />
      )}
    </span>
  );
}
