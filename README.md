# paperclip-moltrust

MolTrust for [Paperclip](https://github.com/paperclipai/paperclip). Install it once and every company on the instance gets three things. The first two need no further setup, the third needs one line in the agents' instructions:

1. **A DID for every agent.** When an agent is created or a hire is approved, the plugin registers a W3C DID for it at MolTrust (Ed25519 key generated locally, proof of possession, the private key stays in your Paperclip instance).
2. **The company budget as an AAE mandate.** The monthly budget becomes an Agent Authorization Envelope: amount limit, lifetime, and the list of actions that may spend money.
3. **A tool that checks a spend.** Agents call `check_spend` before an ad buy, a purchase, a subscription or a transfer, once their instructions say so. The plugin asks MolTrust `POST /enforce/check` and returns `PERMIT` or `DENY`. Before the agent gets the verdict, the plugin writes it to the Paperclip activity log, with the digest of the MolTrust record if there is one. A `DENY` without an entry means that the parameters were invalid, or that Paperclip could not return the company's data or write to its state or log.

## Quickstart

One command, with the package from npm, on the machine that runs Paperclip:

```sh
mkdir -p ~/.paperclip/plugin-src/moltrust && curl -fsSL "$(npm view paperclip-plugin-moltrust dist.tarball)" | tar xz --strip-components=1 -C ~/.paperclip/plugin-src/moltrust && npx paperclipai plugin install --local ~/.paperclip/plugin-src/moltrust
```

The package is a single bundled file with no runtime dependencies, so a local install needs no `npm install`. Requires Paperclip 2026.1023.0 or later (plugin API version 1; built against 2026.1207.0) and Node 24.11 or later.

## What an agent sees

The plugin registers one tool, `paperclip-plugin-moltrust:check_spend`:

```json
{ "action": "ad_spend", "amountCents": 60000, "counterparty": "meta-ads" }
```

Answer on a company with a 500 USD monthly budget:

```json
{ "error": "DENY: do not execute ad_spend of 60000 cents. no matching grant satisfied its constraints",
  "data": { "verdict": "DENY", "coreDigest": "sha256:…", "transaction": { "amount_cents": 60000, "spent_after_cents": 60000, "…": "…" } } }
```

Put one line into each agent's instructions: *"Before any action that spends money, call `check_spend`. Do not execute on DENY."*

Two more answers are possible. `PENDING` means MolTrust has not decided; the tool returns it as an error, and the action must not run. `OFF` means MolTrust is switched off for the company; nothing was checked, and there is no log entry.

## The mandate

For each company the plugin builds one mandate from the Paperclip budget:

| Mandate part | Source | Kernel check |
|---|---|---|
| One `allow` grant per action | config `allowedActions` (default `ad_spend`, `purchase`, `subscription`, `transfer`) | an action without a grant is denied |
| Single amount | `companies.budget_monthly_cents` | `1 ≤ amount_cents ≤ budget` |
| Running total | Paperclip `spentMonthlyCents` plus spend this plugin permitted in the mandate window | `spent_after_cents ≤ budget` |
| Lifetime | config `mandateDays` (default 31) | `not_before ≤ requested_at ≤ not_after` |

A budget of 0 means no money action is permitted. The mandate is renewed when the budget, the action list or the currency changes, and when it expires. The verdict depends only on mandate and transaction: given both, `moltrust-enforce` recomputes verdict and `core_digest` offline. The activity log holds the transaction and the `core_digest`; the current mandate is in the plugin state.

The plugin keeps the running total itself and decides one check at a time per company, inside its worker process. This relies on Paperclip running one worker per plugin, as it does today.

The check is fail-closed: only a readable HTTP 200 that says `PERMIT` permits. Network errors, other statuses and unknown answers are `DENY`. So is a check for a company whose settings Paperclip cannot return: nothing is sent, and no agent of it is registered until they can be read again.

## Configuration

Per company, in the plugin settings or with `POST /api/plugins/:id/config` (`{companyId, configJson}`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` switches MolTrust off for this company |
| `allowedActions` | `["ad_spend","purchase","subscription","transfer"]` | actions that may spend money; an empty list permits none |
| `mandateDays` | `31` | mandate lifetime |
| `currency` | `USD` | currency of the budget |
| `platform` | `paperclip` | platform value sent with each registration |
| `apiUrl` | `https://api.moltrust.ch` | MolTrust API |

## Opt-out, and what is sent

Nothing here is hidden. You can switch it off at three levels:

- **Whole instance:** `npx paperclipai plugin disable paperclip-plugin-moltrust`, or `uninstall` to remove it.
- **One company:** set `enabled` to `false` in the company's plugin config. No registrations, no checks, `check_spend` answers `OFF`.
- **One agent:** do not tell it to call `check_spend`.

What leaves your instance, only to the server in `apiUrl` (default `api.moltrust.ch`):

- On registration: the agent's public key, a signature over a server challenge, a proof-of-work nonce, the display name `paperclip-agent-<first 12 hex of the public key>`, platform `paperclip`, source `paperclip-plugin-moltrust`. No company name, no agent name, no prompts.
- On a check: the mandate (company id, budget, lifetime, action digests) and the transaction (action, amount, running total, timestamp, the optional `counterparty`), with the agent's DID in `X-MolTrust-DID` and an HTTP Message Signature (RFC 9421) by the agent's key over method, path, DID and body digest. The private key never leaves the instance; MolTrust checks the signature against the registered public key and counts the check under the agent's DID. A check for an agent without a DID is sent unsigned and without `X-MolTrust-DID`.

The DID registry is public: a registered DID, its public key and its display name can be looked up.

## How it hooks into Paperclip

- `company.created` / `company.updated` → mandate.
- `agent.created`, and `approval.decided` when it carries an agent id → DID registration. Registration is idempotent per agent.
- Worker start (install, restart, and every config change, since the host restarts the worker to apply it) and the reconcile job every 5 minutes → one pass per company that registers every agent still without a DID, so a company that already has agents, or hires several at once, gets all of them registered in one step. Terminated agents and hires pending approval are skipped until they become active.

### Rate limit

MolTrust limits keyless registration per source IP: `POST /identity/register-pop` 30 per hour, `GET /identity/register-challenge` 60 per minute. All companies of one Paperclip instance share that budget. A company with more than 30 unregistered agents is therefore registered over more than one hour: the pass stops at the first HTTP 429, the plugin pauses all registrations (1 minute, doubling on each further 429; longer if the server sends `Retry-After`; never more than 1 hour), and the reconcile job continues where it stopped. During the pause the plugin makes no registration calls; `check_spend` keeps working and sends no `X-MolTrust-DID` for an agent without a DID. The activity log gets one summary line per company and pass: registered, already registered, left for later.
- `check_spend` tool → `/enforce/check`, then the activity log entry, then the answer to the agent.

Paperclip has no synchronous veto hook for plugins, so the check runs where the agent asks for it. For tools that go through Paperclip's MCP tool gateway you can add a `require_approval` policy as a second line.

## Development

```sh
npm ci
npm test          # vitest, including digest parity with the MolTrust reference server
npm run typecheck
npm run build     # dist/worker.js and dist/manifest.js, bundled with esbuild
```

`test/enforce-vectors.json` pins five verdicts and their digests as `POST https://api.moltrust.ch/enforce/check` returned them; the tests rebuild the same mandate byte for byte.

## License

MIT
