// docs/invariants/empty-action-list-permits-nothing.md
import { expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../../src/manifest.js";
import { createMoltrust, DEFAULT_ACTIONS, settingsFrom } from "../../src/worker.js";
import { actionDigest } from "../../src/moltrust.js";
import { answer } from "../record.js";

const COMPANY = "company-a";

/** One check of 1 USD against a server that permits every action the mandate grants. */
async function check(config: Record<string, unknown>) {
  const harness = createTestHarness({ manifest, config });
  harness.seed({
    companies: [{ id: COMPANY, name: COMPANY, budgetMonthlyCents: 60000, spentMonthlyCents: 0 } as any],
    agents: [{ id: "agent", companyId: COMPANY, name: "agent", status: "idle" } as any],
  });
  let grants = -1;
  const m = createMoltrust(harness.ctx, {
    now: () => new Date("2027-01-02T12:00:00Z"),
    fetch: async (url, init) => {
      if (url.endsWith("/identity/register-challenge")) return Response.json({ challenge: "c.h", pow: { seed: "c", difficulty_bits: 1 } });
      const body = JSON.parse(String(init?.body));
      if (url.endsWith("/identity/register-pop")) return Response.json({ did: `did:moltrust:${String(body.public_key).slice(0, 16)}` });
      grants = body.mandate.grants.length;
      const granted = body.mandate.grants.some((g: any) => g.action_binding === actionDigest(body.transaction.action));
      return Response.json(answer(granted ? "PERMIT" : "DENY", body.mandate, body.transaction));
    },
  });
  const r = await m.checkSpendTool({ action: "purchase", amountCents: 100 }, { companyId: COMPANY, agentId: "agent", runId: "r", projectId: "" });
  return { verdict: (r.data as { verdict?: string } | undefined)?.verdict, grants };
}

it.each([
  ["an empty list", []],
  ["a list without a usable entry", ["", "  ", 7]],
  ["a value that is not a list", "purchase"],
])("%s permits nothing", async (_n, allowedActions) => {
  expect(await check({ allowedActions })).toEqual({ verdict: "DENY", grants: 0 });
});

it("without the setting the default actions apply", async () => {
  expect(settingsFrom({}).allowedActions).toEqual(DEFAULT_ACTIONS);
  expect(await check({})).toEqual({ verdict: "PERMIT", grants: DEFAULT_ACTIONS.length });
});
