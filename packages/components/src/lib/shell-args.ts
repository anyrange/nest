// A command's arguments as a person types them on one line, and back: apart by spaces, in quotes
// where one has a space. Nothing else of a shell: no variables, no globs, no escapes but `\"`.
const PART = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;

export const splitArgs = (line: string): ReadonlyArray<string> =>
  [...line.matchAll(PART)].map(([, double, single, bare]) =>
    double === undefined ? (single ?? bare ?? "") : double.replaceAll(/\\(["\\])/g, "$1"),
  );

export const joinArgs = (args: ReadonlyArray<string>): string =>
  args
    .map((arg) =>
      arg === "" || /[\s"']/.test(arg) ? `"${arg.replaceAll(/(["\\])/g, String.raw`\$1`)}"` : arg,
    )
    .join(" ");
