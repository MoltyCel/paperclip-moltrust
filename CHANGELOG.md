# Changelog

## Unreleased

- `check_spend` compares the record of a PERMIT with the request: mandate digest, transaction digest and verdict must match, and `core_digest` must be the digest of the record. Otherwise the answer is DENY. Until now a PERMIT was taken from the `verdict` field alone.
- `check_spend` signs `POST /enforce/check` with the agent's key (HTTP Message Signature, RFC 9421, Ed25519, with `Content-Digest`). MolTrust counts receipts sent with `X-MolTrust-DID` alone under the client address since 17.12.2026, shared by every agent of the instance; a signed check counts under the agent's DID. Verdicts are unchanged.

## 0.1.1

- Register all agents of a company in one pass (#1). On start (install, restart, config change) the worker registers every eligible agent without a DID, paged at 500 per page. Agents that already have a stored DID are skipped, as are terminated agents and hires pending approval. One activity-log summary per pass.
- Rate limit: a 429 from `register-challenge` or `register-pop` stops the pass and pauses registrations for the worker, starting at 1 minute and doubling up to 1 hour, or longer if `Retry-After` says so. The reconcile job continues where the pass stopped. Only one pass runs at a time.
- Built against `@paperclipai/plugin-sdk` 2026.1207.0 (was 2026.1023.0). The SDK is bundled into `dist/worker.js`; the plugin API version stays 1 and the manifest validates against the 2026.1207.0 schema.
- Note for operators: after updating, the start-up pass makes real registrations at MolTrust for existing agents that have no DID yet.

## 0.1.0

- First release: a W3C DID for every agent on creation or approved hire, the company budget as an AAE mandate, and the fail-closed `check_spend` tool.
