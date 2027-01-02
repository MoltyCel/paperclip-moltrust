import { describe, expect, it } from "vitest";
import { createHash, createPublicKey, verify } from "node:crypto";
import vectors from "./enforce-vectors.json" with { type: "json" };
import { answer } from "./record.js";
import {
  actionDigest,
  buildMandate,
  canonicalize,
  checkSpend,
  mandateDigest,
  RateLimitedError,
  registerAgent,
  retryAfterMs,
  solvePow,
  type FetchLike,
} from "../src/moltrust.js";

describe("canonicalization and digests match the reference server", () => {
  it("rebuilds the pinned mandate byte for byte", () => {
    const m = buildMandate({
      companyId: vectors.mandate.subject.company_id,
      budgetCents: vectors.mandate.budget.amount_cents,
      currency: vectors.mandate.budget.currency,
      allowedActions: ["purchase", "ad_spend"],
      validFrom: vectors.mandate.validity.not_before,
      validUntil: vectors.mandate.validity.not_after,
    });
    expect(m).toEqual(vectors.mandate);
  });

  for (const c of vectors.cases) {
    it(`action and mandate digest: ${c.name}`, () => {
      expect(actionDigest(c.transaction.action)).toBe(c.action_digest);
      expect(mandateDigest(vectors.mandate)).toBe(c.mandate_digest);
    });
  }

  it("sorts keys by UTF-16 code units and refuses non-JSON", () => {
    expect(canonicalize({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(() => canonicalize({ x: Number.NaN })).toThrow();
    expect(() => canonicalize({ x: () => 1 })).toThrow();
  });
});

describe("mandate", () => {
  it("has one grant per action and denies a zero budget by construction", () => {
    const m = buildMandate({ companyId: "c", budgetCents: 0, currency: "USD", allowedActions: ["purchase", "purchase", " "], validFrom: 1, validUntil: 2 });
    expect(m.grants).toHaveLength(1);
    expect(m.grants[0]!.constraints[0]).toEqual({ type: "range", field: "amount_cents", lo: 1, hi: 0 });
  });

  it("rejects a negative budget", () => {
    expect(() => buildMandate({ companyId: "c", budgetCents: -1, currency: "USD", allowedActions: ["x"], validFrom: 1, validUntil: 2 })).toThrow();
  });
});

describe("registration", () => {
  it("solves the proof of work", async () => {
    const nonce = await solvePow("seed", 8);
    expect(nonce).toMatch(/^[0-9a-f]+$/);
  });

  it("sends a valid proof of possession and no Paperclip data in the name", async () => {
    let sent: Record<string, unknown> = {};
    const fake: FetchLike = async (url, init) => {
      if (url.endsWith("/identity/register-challenge")) {
        return Response.json({ challenge: "abc.def", pow: { seed: "abc", difficulty_bits: 4 } });
      }
      sent = JSON.parse(String(init?.body));
      return Response.json({ did: "did:moltrust:1234567890abcdef" });
    };
    const id = await registerAgent({ apiUrl: "https://x", platform: "paperclip", fetch: fake });
    expect(id.did).toBe("did:moltrust:1234567890abcdef");
    expect(sent.platform).toBe("paperclip");
    expect(sent.source).toBe("paperclip-plugin-moltrust");
    expect(sent.display_name).toBe(`paperclip-agent-${id.publicKeyHex.slice(0, 12)}`);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(id.publicKeyHex, "hex")]);
    const ok = verify(null, Buffer.from("abc.def"), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(String(sent.signature), "base64url"));
    expect(ok).toBe(true);
  });

  it("throws on a refused registration so the sweep can retry", async () => {
    const fake: FetchLike = async (url) =>
      url.endsWith("/identity/register-challenge")
        ? Response.json({ challenge: "a.b", pow: { seed: "a", difficulty_bits: 0 } })
        : new Response("rate limited", { status: 429 });
    await expect(registerAgent({ apiUrl: "https://x", platform: "paperclip", fetch: fake })).rejects.toThrow(/429/);
  });

  it("a 429 is a RateLimitedError carrying the route and Retry-After", async () => {
    const fake: FetchLike = async (url) =>
      url.endsWith("/identity/register-challenge")
        ? Response.json({ challenge: "a.b", pow: { seed: "a", difficulty_bits: 0 } })
        : new Response("", { status: 429, headers: { "Retry-After": "120" } });
    const err = await registerAgent({ apiUrl: "https://x", platform: "paperclip", fetch: fake }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err).toMatchObject({ route: "register-pop", retryAfterMs: 120_000 });

    const onChallenge: FetchLike = async () => new Response("", { status: 429 });
    const err2 = await registerAgent({ apiUrl: "https://x", platform: "paperclip", fetch: onChallenge }).catch((e: unknown) => e);
    expect(err2).toMatchObject({ route: "register-challenge", retryAfterMs: null });
  });

  it("reads Retry-After as seconds or as an HTTP date", () => {
    const now = new Date("2026-11-06T12:00:00Z");
    expect(retryAfterMs(new Response("", { headers: { "Retry-After": "30" } }), now)).toBe(30_000);
    expect(retryAfterMs(new Response("", { headers: { "Retry-After": "Fri, 06 Nov 2026 12:05:00 GMT" } }), now)).toBe(300_000);
    expect(retryAfterMs(new Response(""), now)).toBeNull();
    expect(retryAfterMs(new Response("", { headers: { "Retry-After": "soon" } }), now)).toBeNull();
  });
});

describe("checkSpend is fail-closed", () => {
  const mandate = vectors.mandate as Parameters<typeof checkSpend>[0]["mandate"];
  const tx = vectors.cases[0]!.transaction;
  const run = (fake: FetchLike) => checkSpend({ apiUrl: "https://x", did: null, mandate, transaction: tx, fetch: fake });

  it("PERMIT only from a 200 that says PERMIT", async () => {
    const a = answer("PERMIT", mandate, tx);
    const v = await run(async () => Response.json(a));
    expect(v.verdict).toBe("PERMIT");
    expect(v.coreDigest).toBe(a.record.core_digest);
  });

  // The verdict counts only for the mandate and the transaction that were sent.
  const other = { ...tx, amount_cents: tx.amount_cents + 1 };
  it.each([
    ["another transaction", answer("PERMIT", mandate, other)],
    ["another mandate", answer("PERMIT", { ...mandate, validity: { not_before: 0, not_after: 1 } }, tx)],
    ["a record that says DENY", { ...answer("DENY", mandate, tx), verdict: "PERMIT" }],
    ["a core digest of another record", { ...answer("PERMIT", mandate, tx), record: { ...answer("PERMIT", mandate, tx).record, core_digest: "sha256:aa" } }],
    ["no core", { verdict: "PERMIT", reason: "ok", record: { core_digest: "sha256:aa" } }],
    ["no record", { verdict: "PERMIT", reason: "ok" }],
  ] as Array<[string, unknown]>)("DENY on a PERMIT with %s", async (_n, a) => {
    const v = await run(async () => Response.json(a));
    expect(v.verdict).toBe("DENY");
    expect(v.reason).toMatch(/record/);
  });

  it("a DENY stays a DENY with its reason, whatever its record says", async () => {
    const v = await run(async () => Response.json({ verdict: "DENY", reason: "over budget" }));
    expect(v).toMatchObject({ verdict: "DENY", reason: "over budget", fromServer: true });
  });

  // docs/invariants/logged-digest-names-this-check.md
  describe.each(["DENY", "PENDING"] as const)("the digest of a %s", (verdict) => {
    it("is kept when the record belongs to this check", async () => {
      const a = answer(verdict, mandate, tx);
      expect(await run(async () => Response.json(a))).toMatchObject({ verdict, coreDigest: a.record.core_digest });
    });

    it.each([
      ["another transaction", answer(verdict, mandate, other)],
      ["another verdict", { ...answer("PERMIT", mandate, tx), verdict }],
      ["a text instead of a digest", { ...answer(verdict, mandate, tx), record: { ...answer(verdict, mandate, tx).record, core_digest: "see elsewhere" } }],
      ["no core", { verdict, reason: "ok", record: { core_digest: "sha256:aa" } }],
    ] as Array<[string, unknown]>)("is dropped with %s", async (_n, a) => {
      expect(await run(async () => Response.json(a))).toMatchObject({ verdict, coreDigest: null, fromServer: true });
    });
  });

  it.each([
    ["network error", async () => { throw new Error("ECONNREFUSED"); }],
    ["HTTP 500", async () => new Response("x", { status: 500 })],
    ["not JSON", async () => new Response("<html>", { status: 200 })],
    ["unknown verdict", async () => Response.json({ verdict: "ALLOW" })],
  ] as Array<[string, FetchLike]>)("DENY on %s", async (_n, fake) => {
    const v = await run(fake);
    expect(v.verdict).toBe("DENY");
    expect(v.fromServer).toBe(false);
  });
});

describe("checkSpend signs with the agent's key (RFC 9421)", () => {
  const mandate = vectors.mandate as Parameters<typeof checkSpend>[0]["mandate"];
  const tx = vectors.cases[0]!.transaction;
  const DID = "did:moltrust:1234567890abcdef";

  async function identity() {
    const fake: FetchLike = async (url) => {
      if (url.endsWith("/identity/register-challenge")) {
        return Response.json({ challenge: "abc.def", pow: { seed: "abc", difficulty_bits: 4 } });
      }
      return Response.json({ did: DID });
    };
    return registerAgent({ apiUrl: "https://x", platform: "paperclip", fetch: fake });
  }

  function capture() {
    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fake: FetchLike = async (url, init) => {
      seen.push({ url, headers: init?.headers as Record<string, string>, body: String(init?.body) });
      return Response.json(answer("PERMIT", mandate, tx));
    };
    return { seen, fake };
  }

  it("signs over @method, @path, x-moltrust-did and content-digest, verifiable with the registered key", async () => {
    const id = await identity();
    const { seen, fake } = capture();
    const v = await checkSpend({ apiUrl: "https://api.example/base", did: id.did, identity: id, mandate, transaction: tx, fetch: fake });
    expect(v.verdict).toBe("PERMIT");
    const h = seen[0]!.headers;
    expect(h["X-MolTrust-DID"]).toBe(DID);
    // Content-Digest over the exact body that was sent.
    const want = `sha-256=:${createHash("sha256").update(seen[0]!.body).digest("base64")}:`;
    expect(h["Content-Digest"]).toBe(want);
    // Rebuild the signature base from RFC 9421 section 2.5, not from the code under test.
    const m = /^sig1=(\("@method" "@path" "x-moltrust-did" "content-digest"\);created=(\d+);nonce="([^"]+)";keyid="([^"]+)";alg="ed25519")$/.exec(h["Signature-Input"]!);
    expect(m).not.toBeNull();
    expect(m![4]).toBe(`${DID}#key-1`);
    expect(Math.abs(Number(m![2]) - Date.now() / 1000)).toBeLessThan(60);
    const base = [
      `"@method": POST`,
      `"@path": /base/enforce/check`,
      `"x-moltrust-did": ${DID}`,
      `"content-digest": ${want}`,
      `"@signature-params": ${m![1]}`,
    ].join("\n");
    const sig = /^sig1=:([A-Za-z0-9+/]+=*):$/.exec(h["Signature"]!);
    expect(sig).not.toBeNull();
    const pub = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(id.publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    expect(verify(null, Buffer.from(base), pub, Buffer.from(sig![1]!, "base64"))).toBe(true);
  });

  it("uses a fresh nonce for every check", async () => {
    const id = await identity();
    const { seen, fake } = capture();
    await checkSpend({ apiUrl: "https://x", did: id.did, identity: id, mandate, transaction: tx, fetch: fake });
    await checkSpend({ apiUrl: "https://x", did: id.did, identity: id, mandate, transaction: tx, fetch: fake });
    const nonce = (h: Record<string, string>) => /nonce="([^"]+)"/.exec(h["Signature-Input"]!)![1];
    expect(nonce(seen[0]!.headers)).not.toBe(nonce(seen[1]!.headers));
  });

  it("without an identity sends the DID header alone, unsigned", async () => {
    const { seen, fake } = capture();
    await checkSpend({ apiUrl: "https://x", did: DID, mandate, transaction: tx, fetch: fake });
    expect(seen[0]!.headers["X-MolTrust-DID"]).toBe(DID);
    expect(seen[0]!.headers["Signature"]).toBeUndefined();
    expect(seen[0]!.headers["Signature-Input"]).toBeUndefined();
  });

  it("never signs for a DID other than the identity's", async () => {
    const id = await identity();
    const { seen, fake } = capture();
    await checkSpend({ apiUrl: "https://x", did: "did:moltrust:ffffffffffffffff", identity: id, mandate, transaction: tx, fetch: fake });
    expect(seen[0]!.headers["X-MolTrust-DID"]).toBe("did:moltrust:ffffffffffffffff");
    expect(seen[0]!.headers["Signature"]).toBeUndefined();
  });
});
