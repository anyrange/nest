---
name: trace-a-claim
description: How to settle a question about the code by reading it, without running anything. Use before you report a finding, to check that the failure it describes can happen.
---

# Trace a claim through the code

You have no shell, so a finding stands on what the code says. Before you report one, follow the
input or state it names to the line, and note each step you read.

1. Start at the line you think is wrong. Read the whole function, not only the hunk.
2. Find each caller: search for the function's name, and read how each one calls it. A call
   that never passes the input in question rules that path out.
3. Read the guards on the way: a check, an early return, a type that excludes the value, a
   default. One of them may already stop the failure.
4. Compare with the base. Show the same file at the base with the git tool; if the base fails
   the same way, this change did not cause it.
5. Read the tests that cover the code. A test that exercises the case and expects the current
   behaviour is evidence against the finding; no test is not evidence for it.

State the path you read in the finding's body: the caller, the guard that is missing, the value
that gets through. When a step depends on something you cannot read here (a service, a
configuration outside the repository), say so, and lower the severity.
