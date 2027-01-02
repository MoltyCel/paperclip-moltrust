# An empty action list permits nothing

`allowedActions` lists the actions that may spend money. A company that sets it to an empty list has said that
none may.

Rules:

1. The default actions apply only when `allowedActions` is not set at all.
2. An empty list, a list without a usable entry and a value that is not a list give a mandate without grants.
   MolTrust denies every action against it.

Enforced by `test/invariants/empty-action-list.test.ts`, which runs in `npm test` (CI job `test`).
