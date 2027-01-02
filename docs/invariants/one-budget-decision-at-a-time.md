# One budget decision at a time per company

`check_spend` decides against a running total that the plugin keeps itself: `POST /enforce/check` applies the
ranges of the mandate to the numbers it is sent and holds no total. Paperclip sends tool calls to the worker
without waiting for the previous one, so several agents of a company can ask at the same moment.

Rules:

1. Reading the company's ledger, asking `/enforce/check` and writing the ledger back is one step. No other
   check of the same company runs in between, whichever agent asked.
2. The sum of all permitted amounts in a mandate window never exceeds the budget, and the ledger equals that sum.
3. The company mandate is renewed in the same queue, so the window cannot change under a running check.
4. A check that is denied, fails or gets no answer does not hold up the next one: `/enforce/check` has
   `CHECK_TIMEOUT_MS` to answer, after that the verdict is DENY.
5. A check that is older than `CHECK_MAX_WAIT_MS` when its turn comes is denied without asking. Paperclip gives
   up on a tool call after 30 seconds, and a PERMIT that arrives later would use up budget nobody spends.
6. Companies do not wait for each other.
7. An agent without a DID is registered before its check queues. Both calls and the proof of work together have
   `REGISTER_TIMEOUT_MS`, after that the check goes on without a DID. The proof of work is computed in slices, so
   that checks and timers of other agents run in between.
8. The answer on a transaction is in the activity log before the agent gets it, and both say the same. A PERMIT
   that cannot be booked is logged and answered as DENY. If the entry cannot be written, the answer is DENY.

The queue lives in the worker process. Paperclip runs one worker per plugin.

Each call to Paperclip itself ends after 30 seconds (plugin SDK), so a host that does not answer delays the queue
and cannot stop it.

Enforced by `test/invariants/one-budget-decision.test.ts`, `test/invariants/silent-server.test.ts` and, for
rule 8, `test/worker.test.ts`, which run in `npm test` (CI job `test`).
