// docs/invariants/unreadable-settings-send-nothing.md
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../../src/manifest.js";
import { createMoltrust } from "../../src/worker.js";

const A = "company-a";
const B = "company-b";

/** The host refuses to read the settings of company A. */
function setup() {
  const urls: string[] = [];
  const harness = createTestHarness({ manifest, config: {} });
  harness.seed({
    companies: [A, B].map((id) => ({ id, name: id, budgetMonthlyCents: 60000, spentMonthlyCents: 0 }) as any),
    agents: [A, B].map((c) => ({ id: `${c}-agent`, companyId: c, name: c, status: "idle" }) as any),
  });
  const get = harness.ctx.config.get.bind(harness.ctx.config);
  harness.ctx.config.get = async (companyId?: string) => {
    if (companyId === A) throw new Error("host database unavailable");
    return get(companyId);
  };
  const m = createMoltrust(harness.ctx, {
    now: () => new Date("2027-01-02T12:00:00Z"),
    fetch: async (url, init) => {
      urls.push(url);
      if (url.endsWith("/identity/register-challenge")) return Response.json({ challenge: "c.h", pow: { seed: "c", difficulty_bits: 1 } });
      return Response.json({ did: `did:moltrust:${String(JSON.parse(String(init?.body)).public_key).slice(0, 16)}` });
    },
  });
  return { m, urls, harness };
}

describe("a company whose settings cannot be read", () => {
  it("check_spend answers DENY and sends nothing", async () => {
    const { m, urls } = setup();
    const r = await m.checkSpendTool({ action: "purchase", amountCents: 100 }, { companyId: A, agentId: `${A}-agent`, runId: "r", projectId: "" });
    expect(r.error).toMatch(/^DENY/);
    expect(urls).toEqual([]);
  });

  it("registers no agent", async () => {
    const { m, urls } = setup();
    expect(await m.ensureAgent(A, `${A}-agent`)).toBeNull();
    expect(urls).toEqual([]);
  });

  it("does not keep the sweep from the other companies", async () => {
    const { m, harness } = setup();
    expect(await m.sweep()).toMatchObject({ companies: 2, registered: 1 });
    const did = (c: string) => harness.getState({ scopeKind: "agent", scopeId: `${c}-agent`, namespace: "moltrust", stateKey: "identity" });
    expect(did(A)).toBeFalsy();
    expect(did(B)).toBeTruthy();
  });
});
