# Changelog

## 0.1.2

- `check_spend` decides one check at a time per company. Until now several agents of a company could ask at the same moment, each was compared with the same running total, and together they were permitted more than the budget. The ledger then held only one of the amounts.
- `/enforce/check` has 10 seconds to answer, after that the verdict is DENY. A check that is more than 15 seconds old when its turn comes, registration included, is denied and can be asked again. Calls to Paperclip itself come on top of these times.
- When Paperclip cannot return the settings of a company, `check_spend` answers DENY, nothing is sent and no agent is registered. Until now the defaults applied, even for a company that was switched off.
- The two MolTrust calls that register an agent have 10 seconds together, proof of work included. Until now a silent server could hold up the first check of an agent, and the proof of work held up every other check while it ran.
- An error during a check is answered with DENY. A PERMIT that cannot be booked is answered and logged as DENY. Amounts and budgets beyond the safe integer range are refused.
- An empty `allowedActions` list permits nothing. Until now it permitted the four default actions, and so did a value that is not a list.
- The activity log keeps the digest of a DENY or PENDING only when its record belongs to the check.
- The tool parameter `description` is gone. It was never used.
- `check_spend` compares the record of a PERMIT with the request: mandate digest, transaction digest and verdict must match, and `core_digest` must be the digest of the record. Otherwise the answer is DENY. Until now a PERMIT was taken from the `verdict` field alone.
- `check_spend` signs `POST /enforce/check` with the agent's key (HTTP Message Signature, RFC 9421, Ed25519, with `Content-Digest`). MolTrust counts receipts sent with `X-MolTrust-DID` alone under the client address since 17.12.2026, shared by every agent of the instance; a signed check counts under the agent's DID. Verdicts are unchanged.

## 0.1.1

- Register all agents of a company in one pass (#1). On start (install, restart, config change) the worker registers every eligible agent without a DID, paged at 500 per page. Agents that already have a stored DID are skipped, as are terminated agents and hires pending approval. One activity-log summary per pass.
- Rate limit: a 429 from `register-challenge` or `register-pop` stops the pass and pauses registrations for the worker, starting at 1 minute and doubling up to 1 hour, or longer if `Retry-After` says so. The reconcile job continues where the pass stopped. Only one pass runs at a time.
- Built against `@paperclipai/plugin-sdk` 2026.1207.0 (was 2026.1023.0). The SDK is bundled into `dist/worker.js`; the plugin API version stays 1 and the manifest validates against the 2026.1207.0 schema.
- Note for operators: after updating, the start-up pass makes real registrations at MolTrust for existing agents that have no DID yet.

## 0.1.0

- First release: a W3C DID for every agent on creation or approved hire, the company budget as an AAE mandate, and the fail-closed `check_spend` tool.
