---
"@anyrange/nest": minor
---

`ssh({ server })` of `@anyrange/nest/remote/ssh` also takes a function that gives the server, called once, when a machine is first reached or updated: an app can bundle its server then and not at its own start.
