// docs/invariants/one-budget-decision-at-a-time.md, rules 4 and 7
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMandate, checkSpend, registerAgent, solvePow } from "../../src/moltrust.js";

/** A real server and the real fetch: it sends the headers and half a body, then nothing. */
let server: Server;
let apiUrl: string;
let complete: Record<string, unknown>;
const limits: number[] = [];

beforeEach(async () => {
  complete = {};
  server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    const body = complete[req.url!];
    if (body) res.end(JSON.stringify(body));
    else res.write('{"verdict":');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  limits.length = 0;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (limits.push(ms), timeout(200)));
});

afterEach(() => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
});

const register = () => registerAgent({ apiUrl, platform: "paperclip", fetch: (u, i) => fetch(u, i) });

describe("a server that stops in the middle of its answer", () => {
  it("/enforce/check: DENY once the time is up", async () => {
    const mandate = buildMandate({ companyId: "c", budgetCents: 100, currency: "USD", allowedActions: ["purchase"], validFrom: 1, validUntil: 2 });
    const transaction = { action: { verb: "purchase", currency: "USD" }, amount_cents: 1, spent_after_cents: 1, requested_at: 1 };
    const v = await checkSpend({ apiUrl, did: null, mandate, transaction, fetch: (u, i) => fetch(u, i) });
    expect(v.verdict).toBe("DENY");
    expect(limits).toEqual([10_000]);
  });

  it("register-challenge: the registration ends", async () => {
    await expect(register()).rejects.toThrow();
    expect(limits).toEqual([10_000]);
  });

  it("register-pop: the registration ends, both calls share one limit", async () => {
    complete["/identity/register-challenge"] = { challenge: "c.h", pow: { seed: "c", difficulty_bits: 1 } };
    await expect(register()).rejects.toThrow();
    expect(limits).toEqual([10_000]);
  });
});

it("a proof of work that cannot be solved in time ends the registration", async () => {
  complete["/identity/register-challenge"] = { challenge: "c.h", pow: { seed: "c", difficulty_bits: 200 } };
  await expect(register()).rejects.toThrow();
  expect(limits).toEqual([10_000]);
});

it("the proof of work lets other work run in between", async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  await solvePow("seed", 18);
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(5);
});
