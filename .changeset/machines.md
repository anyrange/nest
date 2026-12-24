---
"@anyrange/nest": minor
---

One Nest can reach other machines for its clients, so that a phone or a laptop holds one address and one token:

- `nest.machines` keeps the machines (`add`, `list`, `read`, `status`, `remove`, `kinds`), by the environment that must answer there. `machines.connect(name)` gives a machine's Nest, on the main Nest and through `connectNest` alike, with its feeds, files and the app's own routes (`fetch`). `nest machine` does the same from the CLI, `/machines` over HTTP, and `machineKinds` adds ways to reach one.
- A machine you can `ssh` into needs nothing else: `machines.add("box", { kind: "ssh", settings: { host } })`, or `nest machine add box --ssh <host>`, puts `nest serve` there (and Node, where there is none), starts it, and reaches it through a tunnel. `machines.update` brings it to the main Nest's version. An app gives its own server with `ssh({ server })` of `@anyrange/nest/ssh`.
- A token made with `nest.tokens.create` (`nest token add`) takes `access`, `read`, `use` or `full` (the default, as before), and the `machines` it reaches (none by default).
- `nest.tokens.caller(request)` says who calls an app's own route and what they may do, for a request another Nest passed on too.
- What a client's token asks for is written down as its (`actor`), where the request names nobody.
- A `RemoteError` may have the reason `machine_unreachable`: the main Nest answers, and the machine behind it does not.
