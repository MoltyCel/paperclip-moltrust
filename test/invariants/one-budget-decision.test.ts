// docs/invariants/one-budget-decision-at-a-time.md
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../../src/manifest.js";
import { CHECK_MAX_WAIT_MS, createMoltrust } from "../../src/worker.js";
import { CHECK_TIMEOUT_MS, type FetchLike } from "../../src/moltrust.js";
import { answer } from "../record.js";

const BUDGET = 60000;
const A = "company-a";
const B = "company-b";
const agentsOf = (company: string) => [1, 2, 3, 4].map((i) => `${company}-agent-${i}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** /enforce/check as MolTrust answers it: the mandate's ranges, no total of its own. */
function setup(opts: { check?: (n: number, init?: RequestInit) => Promise<Response> | null } = {}) {
  let t = Date.parse("2027-01-02T12:00:00Z");
  let n = 0;
  const running = new Map<string, number>();
  const overlaps: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (url.endsWith("/identity/register-challenge")) return Response.json({ challenge: "c.h", pow: { seed: "c", difficulty_bits: 1 } });
    if (url.endsWith("/identity/register-pop")) {
      return Response.json({ did: `did:moltrust:${String(JSON.parse(String(init?.body)).public_key).slice(0, 16)}` });
    }
    const { mandate, transaction } = JSON.parse(String(init?.body));
    const company = mandate.subject.company_id as string;
    if (running.get(company)) overlaps.push(company);
    running.set(company, (running.get(company) ?? 0) + 1);
    try {
      const special = opts.check?.(++n, init);
      if (special) return await special;
      await pause(5);
      const ok = mandate.grants[0].constraints.every((c: any) => c.lo <= transaction[c.field] && transaction[c.field] <= c.hi);
      return Response.json(answer(ok ? "PERMIT" : "DENY", mandate, transaction));
    } finally {
      running.set(company, running.get(company)! - 1);
    }
  };
  const harness = createTestHarness({ manifest, config: {} });
  harness.seed({
    companies: [A, B].map((id) => ({ id, name: id, budgetMonthlyCents: BUDGET, spentMonthlyCents: 0 }) as any),
    agents: [A, B].flatMap((c) => agentsOf(c).map((id) => ({ id, companyId: c, name: id, status: "idle" }) as any)),
  });
  // Every look at the clock is a second later, so two mandates built for one company differ in their window.
  const m = createMoltrust(harness.ctx, { fetch, now: () => new Date((t += 1000)) });
  const spend = (company: string, agent: number, amountCents: number) =>
    m.checkSpendTool({ action: "purchase", amountCents }, { companyId: company, agentId: agentsOf(company)[agent]!, runId: "r", projectId: "" });
  const ledger = (company: string) =>
    (harness.getState({ scopeKind: "company", scopeId: company, namespace: "moltrust", stateKey: "ledger" }) as any)?.permittedCents ?? 0;
  return { m, spend, ledger, overlaps };
}

const verdicts = (rs: Array<{ data?: unknown }>) => rs.map((r) => (r.data as any)?.verdict).sort();
const permitted = (rs: Array<{ data?: unknown }>) =>
  rs.reduce((sum, r) => sum + ((r.data as any)?.verdict === "PERMIT" ? (r.data as any).transaction.amount_cents : 0), 0);

describe("one budget decision at a time per company", () => {
  it("two agents ask for the whole budget at once: one PERMIT, one DENY", async () => {
    const { spend, ledger } = setup();
    const r = await Promise.all([spend(A, 0, BUDGET), spend(A, 1, BUDGET)]);
    expect(verdicts(r)).toEqual(["DENY", "PERMIT"]);
    expect(ledger(A)).toBe(BUDGET);
  });

  it("one agent asks twice at once: one PERMIT", async () => {
    const { spend } = setup();
    expect(verdicts(await Promise.all([spend(A, 0, BUDGET), spend(A, 0, BUDGET)]))).toEqual(["DENY", "PERMIT"]);
  });

  it("forty checks at once, mixed amounts: the sum stays in the budget and the ledger equals it", async () => {
    const { spend, ledger, overlaps } = setup();
    const r = await Promise.all(Array.from({ length: 40 }, (_, i) => spend(A, i % 4, 1000 + ((i * 7919) % 9000))));
    expect(permitted(r)).toBeLessThanOrEqual(BUDGET);
    expect(permitted(r)).toBeGreaterThan(0);
    expect(ledger(A)).toBe(permitted(r));
    expect(overlaps).toEqual([]);
  });

  it("the mandate is not replaced under a running check", async () => {
    const { m, spend, ledger } = setup();
    const [, first] = await Promise.all([m.ensureMandate(A), spend(A, 0, BUDGET), m.ensureMandate(A)]);
    const second = await spend(A, 1, BUDGET);
    expect(verdicts([first, second])).toEqual(["DENY", "PERMIT"]);
    expect(ledger(A)).toBe(BUDGET);
  });

  it("a forced renewal during a check waits for it", async () => {
    let renewed = false;
    let renewedDuringCheck: boolean | undefined;
    const s = setup({
      check: (n) => (n === 1 ? pause(50).then(() => ((renewedDuringCheck = renewed), new Response("", { status: 503 }))) : null),
    });
    await s.m.ensureMandate(A);
    const check = s.spend(A, 0, BUDGET);
    await pause(20);
    await Promise.all([check, s.m.ensureMandate(A, true).then(() => (renewed = true))]);
    expect(renewedDuringCheck).toBe(false);
  });

  it("a check that fails or is denied lets the next one through", async () => {
    const { spend, ledger } = setup({ check: (n) => (n === 1 ? Promise.reject(new Error("connection reset")) : null) });
    const r = await Promise.all([spend(A, 0, BUDGET), spend(A, 1, BUDGET + 1), spend(A, 2, BUDGET)]);
    expect(r.map((x) => (x.data as any).verdict)).toEqual(["DENY", "DENY", "PERMIT"]);
    expect(ledger(A)).toBe(BUDGET);
  });

  it("a check without an answer ends as DENY and lets the next one through", async () => {
    // A server that never answers: only the signal the plugin passes along ends the call.
    const silent = (init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    const { spend } = setup({ check: (n, init) => (n === 1 ? silent(init) : null) });
    const r = await Promise.all([spend(A, 0, BUDGET), spend(A, 1, BUDGET)]);
    expect(r.map((x) => (x.data as any).verdict)).toEqual(["DENY", "PERMIT"]);
  });

  it("a check that waited too long is denied and books nothing", async () => {
    expect(CHECK_MAX_WAIT_MS + CHECK_TIMEOUT_MS).toBeLessThan(30_000); // Paperclip's limit for a tool call
    const { spend, ledger } = setup({ check: (n) => (n === 1 ? pause(50).then(() => new Response("", { status: 503 })) : null) });
    const first = spend(A, 0, BUDGET);
    const second = spend(A, 1, BUDGET);
    await pause(20);
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now + CHECK_MAX_WAIT_MS + 1000);
    try {
      expect(verdicts(await Promise.all([first, second]))).toEqual(["DENY", "DENY"]);
      expect(((await second).data as any).reason).toMatch(/ask again/);
      expect(ledger(A)).toBe(0);
    } finally {
      clock.mockRestore();
    }
    expect(((await spend(A, 2, BUDGET)).data as any).verdict).toBe("PERMIT");
  });

  it("companies do not wait for each other", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { m, spend } = setup({ check: (n) => (n === 1 ? held.then(() => new Response("", { status: 503 })) : null) });
    await Promise.all([m.registerCompany(A), m.registerCompany(B)]);
    const a = spend(A, 0, BUDGET);
    await pause(30);
    const b = await spend(B, 0, BUDGET); // would hang here if B waited for A
    expect((b.data as any).verdict).toBe("PERMIT");
    release();
    expect((await a).error).toMatch(/^DENY/);
  });
});
