---
"@anyrange/nest": minor
---

Nest itself costs far less: a commit no longer makes every open feed query the store, so many runs at
once no longer slow each other down, and a thread's timeline reads the events of its ended runs once.
