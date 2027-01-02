# A logged digest names the record of this check

The activity log keeps the `core_digest` of each answer, so that the verdict can be recomputed later. A digest
that belongs to another record, or is no digest at all, would send the reader to the wrong evidence.

Rules:

1. The plugin keeps a `core_digest` only when the record names the mandate, the transaction and the verdict of
   this check, and the digest is the digest of the record's core. This holds for PERMIT, DENY and PENDING.
2. A PERMIT without such a record is a DENY.
3. A DENY or PENDING without such a record keeps its verdict and has no digest.

Enforced by `test/moltrust.test.ts`, which runs in `npm test` (CI job `test`).
