---
"@anyrange/nest": patch
---

An ACP form's integer field takes only a whole number a JSON number keeps exactly: an answer like `2.5`, or one past 2^53, is left out rather than sent to the agent as a fraction or a rounded number.
