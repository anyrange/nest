// Markdown as the pieces that can be parsed apart. A reply grows at its end: with each piece
// parsed by itself, only the last is parsed again when more of it comes.

/** An address or a note defined in one place is read in another, and HTML may hold blank lines. */
const WHOLE = /^ {0,3}(?:<|\[[^\]\n]+\]:)/m;

/** What opens a block after a blank line whatever came before it: never a list going on. */
const OPENS = /^(?:#{1,6} |`{3}|~{3}|\*\*[^\s*]|[^\s\d#`~*+\-_=<>|[\]:])/;

const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;

const widthOf = (indent: string) => indent.replaceAll("\t", "    ").length;

/**
 * Splits where a block surely ends: before a line at the margin that follows a blank one, outside
 * a code fence. Where that is unsure (a list, a quote, a table) the pieces stay one. Joined, they
 * are the text; a piece keeps its place and, but for the last, its text while more is added.
 */
export const markdownBlocks = (text: string): ReadonlyArray<string> => {
  if (WHOLE.test(text)) {
    return [text];
  }
  const blocks: Array<string> = [];
  let from = 0;
  let at = 0;
  let blank = false;
  let fence: { readonly marks: string; readonly indent: number } | undefined;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const next = end === -1 ? text.length : end + 1;
    const line = text.slice(at, end === -1 ? text.length : end);
    if (fence === undefined && blank && OPENS.test(line)) {
      blocks.push(text.slice(from, at));
      from = at;
    }
    const [, space = "", marks = "", rest = ""] = FENCE.exec(line) ?? [];
    const indent = widthOf(space);
    if (fence === undefined) {
      // Backticks after it on the line make it code in a sentence.
      if (marks !== "" && !(marks.startsWith("`") && rest.includes("`"))) {
        fence = { marks, indent };
      }
    } else if (
      marks.startsWith(fence.marks) &&
      rest.trim() === "" &&
      // One further in is a line of the code.
      indent <= fence.indent + 3
    ) {
      fence = undefined;
    }
    blank = line.trim() === "";
    at = next;
  }
  blocks.push(text.slice(from));
  return blocks;
};
