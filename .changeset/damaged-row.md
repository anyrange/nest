---
"@anyrange/nest": patch
---

One stored row that does not decode no longer stops the worker for good. A damaged row is left out of lists and logged once by its id, a run that it belongs to is left as it is, and every other run goes on.
