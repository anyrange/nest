---
"@anyrange/nest": minor
---

Any database can hold a Nest's store. `defineStorage` types an adapter: it makes the tables it is given, finds rows by simple conditions and writes them in a transaction, with promises or without, and Nest does the rest the same on every database. `attachments` takes an `AttachmentStorage` (`put`, `get`, `meta`, `list`, `remove`), such as a bucket, as well as a directory. `docs/integrations/storage.md` has the contract, which is experimental.

`memory()` and `sqlite(file)` are used as before. A SQLite file is brought to a new schema version when it is first opened, and an older Nest then refuses it: stop every process on the file before you upgrade, and keep a copy if you may go back.

To migrate, where you used what is below them: the type `Storage` is `StorageAdapter`; `Storage.make(kind, shared, layer)` is `defineStorage({ ... })`, and `storage` in `nest/effect` takes a layer of `Store` as it is; `Store.layerMemory()` is `layer()` of `nest/storage/memory`; `ownedPaths` is `paths`. `observability()` over a storage that outlives the process and has no `directory` has to be given its `file`.
