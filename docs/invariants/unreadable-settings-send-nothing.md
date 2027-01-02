# A company whose settings cannot be read sends nothing

`enabled: false` switches MolTrust off for a company, and `apiUrl` names the server its data goes to. When
Paperclip cannot return the settings, the plugin knows neither. The defaults would switch the company on and
send its data to `api.moltrust.ch`.

Rules:

1. `check_spend` answers DENY and makes no call.
2. No agent of the company is registered. The reconcile job tries again.
3. The other companies of the instance are not affected.

A company without settings is a different case: Paperclip answers with an empty object, and the defaults apply.

Enforced by `test/invariants/unreadable-settings.test.ts`, which runs in `npm test` (CI job `test`).
