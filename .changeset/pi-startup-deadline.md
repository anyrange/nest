---
"@anyrange/nest": patch
---

Pi: a session no longer fails to open when Pi takes longer than a command's timeout to load its extensions. Its first answer gets a minute, or `NEST_PI_REQUEST_TIMEOUT` if longer.
