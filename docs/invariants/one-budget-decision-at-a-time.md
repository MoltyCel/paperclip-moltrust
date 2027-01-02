# One budget decision at a time per company

`check_spend` decides against a running total that the plugin keeps itself: `POST /enforce/check` applies the
ranges of the mandate to the numbers it is sent and holds no total. Paperclip sends tool calls to the worker
without waiting for the previous one, so several agents of a company can ask at the same moment.

Rules:

1. Reading the company's ledger, asking `/enforce/check` and writing the ledger back is one step. No other
   check of the same company runs in between, whichever agent asked.
2. The sum of all permitted amounts in a mandate window never exceeds the budget, and the ledger is never below
   that sum. It is above it when a booked PERMIT does not reach the agent, because the log entry failed or
   Paperclip had given up on the call. The amount stays booked, so later checks are denied earlier.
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

Limits of these rules:

- The queue lives in the worker process, and Paperclip's plugin state has no atomic update. The rules hold while
  Paperclip runs one worker per plugin, as it does today. Two workers on the same state could each permit the budget.
- The two times in rules 4 and 5 cover the wait and the call to MolTrust. They are no limit for the whole check: it
  also reads and writes in Paperclip several times, and each of those calls ends after 30 seconds (plugin SDK). A
  slow Paperclip host therefore delays the queue of a company beyond these times. It cannot stop it for good.

Enforced by `test/invariants/one-budget-decision.test.ts`, `test/invariants/silent-server.test.ts` and, for
rule 8, `test/worker.test.ts`, which run in `npm test` (CI job `test`).
