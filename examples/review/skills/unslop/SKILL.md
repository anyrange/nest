---
name: unslop
description: How to word text that developers read on GitHub so it says something and reads as a person wrote it. Read it before you write a result whose text is posted, such as a review, a finding, a reply, a comment, or a pull request's description.
---

# Write for the developer who reads it

A developer reads what you post between other work, on the pull request or issue it is about. Every sentence either tells them something about this change that they did not know, or it costs them time. Write the first kind, then go over the text once more and ask what in it reads as generated; fix that too.

## Say something about this change

- Name the mechanism, the value, or the line. "Handles edge cases correctly" says nothing; "returns an empty list when `limit` is 0" does.
- Cut a sentence that could stand unchanged on another pull request: "Follows existing patterns without introducing new dependencies", "Keeps the change focused and minimal", "No unrelated changes". When a check found nothing worth saying, say nothing.
- Do not narrate your process. "Independent inspection and isolated model execution with mocked persistence confirmed the selection switch" is "A test with a mocked database selected the older balance".
- Do not praise the change or the author, and do not thank them, apologize, or offer further help.
- Say what you did not confirm once, where it matters, and stop hedging after that. "Could potentially lead to" is "can cause".

## Plain words and whole sentences

- One idea per sentence. Split a sentence the reader has to read twice, and drop the clauses that carry nothing.
- Use the plain word: "use", not "leverage" or "utilize"; "is", not "serves as" or "stands as"; "has", not "boasts" or "features"; "to", not "in order to"; "because", not "due to the fact that".
- No AI vocabulary: additionally, crucial, delve, enhance, ensure (when "make sure" or the mechanism will do), robust, seamless, comprehensive, pivotal, showcase, underscore, landscape, surface (as in "API surface").
- No adverbs that prop up a verb: "correctly identifies", "properly handles", "significantly improves". Name what it does, or the number.
- Active voice with the actor named: "the job retries the request", not "the request is retried". Passive only when the actor is unknown.
- No stacked nouns. "Snapshot-selection reproduction" is "reproducing which snapshot it selects".
- Write whole sentences with their articles and verbs. No arrows, no symbol shorthand, and no abbreviation the reader has to decode.
- Pick one name for a thing and keep it. Do not cycle synonyms for variety.
- No "not just X, but Y", no "from X to Y" over things that are not a range, and no lists forced into threes.
- No metaphors or flourishes where a literal phrase exists: "the guard rides along with the request" is "the request carries the guard".

## Punctuation and formatting

- No em dashes or en dashes. End the sentence, or use a comma.
- Straight quotes and apostrophes only: `'` and `"`, never `’`, `“`, or `”`.
- A colon goes before a list or an example, not between two clauses as a connector.
- Sentence case in headings and titles.
- Bold only what the reader must not miss, and never a label that restates its line, such as "**Performance:** Performance improved".
- No emoji.
- Keep code, paths, identifiers, commands, and values in inline code, exactly as the code has them.
