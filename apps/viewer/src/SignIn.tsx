// The page of one who may not read yet: a token is asked for, and kept for this tab.
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import type { NestError } from "@nest/core/plain";

export const SignIn = ({
  error,
  tried,
  onToken,
}: {
  /** Why the last token would not do. */
  readonly error: NestError;
  /** Whether there was one. */
  readonly tried: boolean;
  readonly onToken: (token: string) => void;
}) => {
  const id = useId();
  const [token, setToken] = useState("");
  // What it said tells a token it does not know from one that may only send.
  const said = tried ? `This token may not read telemetry. ${error.message}` : undefined;
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center px-5 py-10">
      <h1 className="text-lg font-medium">Nest telemetry</h1>
      <form
        className="mt-4 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim() !== "") {
            onToken(token.trim());
          }
        }}
      >
        <label htmlFor={id} className="text-[13px]">
          Token
        </label>
        <Input
          id={id}
          type="password"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={token}
          aria-invalid={said !== undefined}
          aria-describedby={`${id}-help`}
          onChange={(event) => setToken(event.target.value)}
          className="-mt-1.5 h-9 pointer-coarse:h-11"
        />
        <div id={`${id}-help`} className="flex flex-col gap-2 text-[13px] leading-5">
          {said === undefined ? null : (
            <p role="alert" className="text-destructive">
              {said}
            </p>
          )}
          <p className="text-muted-foreground">
            One that may read is enough:
            <code className="mt-0.5 block font-mono text-xs text-foreground">
              nest token add viewer --access read
            </code>
          </p>
        </div>
        <Button type="submit" disabled={token.trim() === ""} className="h-9 pointer-coarse:h-11">
          Sign in
        </Button>
      </form>
    </main>
  );
};
