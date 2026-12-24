---
"@anyrange/nest": minor
---

`switchAt` is gone from providers, with `nest provider --switch-at`: when to leave a plan before its limit is your app's to say. Read `nest.usage.limits()` and give the dispatch its `models` in the order you want ([an example](https://github.com/anyrange/nest/blob/main/docs/guide/models.md#leaving-a-plan-early)). One that was saved is ignored. Failover, cooldowns, and pausing until a limit resets are as they were. `Limits.leftFor` of `@anyrange/nest/effect` is gone too.
