// A command's arguments as a person types them on one line, and back: apart by spaces, in quotes
// where one has a space. Nothing else of a shell: no variables, no globs, no escapes but `\"`.
const QUOTED = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
/** One argument: quoted pieces and bare ones with no space between. A quote never closed is itself. */
const ARG = new RegExp(String.raw`(?:${QUOTED.source}|\S)+`, "g");

export const splitArgs = (line: string): ReadonlyArray<string> =>
  (line.match(ARG) ?? []).map((arg) =>
    arg.replaceAll(QUOTED, (_, double: string | undefined, single: string | undefined) =>
      double === undefined ? (single ?? "") : double.replaceAll(/\\(["\\])/g, "$1"),
    ),
  );

export const joinArgs = (args: ReadonlyArray<string>): string =>
  args
    .map((arg) =>
      arg === "" || /[\s"']/.test(arg) ? `"${arg.replaceAll(/(["\\])/g, String.raw`\$1`)}"` : arg,
    )
    .join(" ");
