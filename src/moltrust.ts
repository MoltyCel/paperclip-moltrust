import { createHash, generateKeyPairSync, sign, createPrivateKey, KeyObject, randomBytes } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_API_URL = "https://api.moltrust.ch";
export const DEFAULT_PLATFORM = "paperclip";
export const SOURCE = "paperclip-plugin-moltrust";
/** How long /enforce/check may take, body included. Checks of one company wait for each other. */
export const CHECK_TIMEOUT_MS = 10_000;
/** How long one registration may take: both calls and the proof of work. check_spend waits for it. */
export const REGISTER_TIMEOUT_MS = 10_000;
export const MANDATE_PROFILE = "paperclip-company-budget/v1";

const TAG_ACTION = "aae:enforce-action:v1\u0000";
const TAG_MANDATE = "aae:enforce-mandate:v1\u0000";
const TAG_TRANSACTION = "aae:enforce-transaction:v1\u0000";
const TAG_CORE = "aae:enforce-core:v1\u0000";
const HEX_RE = /^[0-9a-f]+$/;

/** RFC 8785 JSON canonicalization for the JSON values a mandate and a transaction carry. */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    keys.sort((a, b) => {
      const ua = utf16(a);
      const ub = utf16(b);
      for (let i = 0; i < Math.min(ua.length, ub.length); i++) {
        if (ua[i] !== ub[i]) return ua[i]! - ub[i]!;
      }
      return ua.length - ub.length;
    });
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
  }
  throw new Error(`value of type ${typeof value} is not JSON`);
}

function utf16(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}

function taggedDigest(tag: string, value: unknown): string {
  const h = createHash("sha256");
  h.update(Buffer.from(tag, "utf8"));
  h.update(Buffer.from(canonicalize(value), "utf8"));
  return "sha256:" + h.digest("hex");
}

/** `sha256:<hex>` over the domain tag and JCS(action), as `action_digest` in moltrust-enforce. */
export function actionDigest(action: Record<string, unknown>): string {
  return taggedDigest(TAG_ACTION, action);
}

/** `mandate_digest` as the enforce record carries it. */
export function mandateDigest(mandate: unknown): string {
  return taggedDigest(TAG_MANDATE, mandate);
}

/**
 * Why the record of an answer does not belong to this mandate, transaction and
 * verdict, or null when it does: both digests are the ones computed here from what
 * was sent, the record itself says `verdict`, and its core_digest is the digest of its core.
 * An answer meant for another request, or replayed from an earlier one, fails.
 */
export function recordProblem(record: unknown, mandate: unknown, transaction: unknown, verdict: Verdict["verdict"] = "PERMIT"): string | null {
  const { core, core_digest } = (record ?? {}) as { core?: Record<string, unknown>; core_digest?: unknown };
  if (!core || typeof core !== "object") return "the record has no core";
  try {
    if (core.mandate_digest !== mandateDigest(mandate)) return "the record names another mandate";
    if (core.transaction_digest !== taggedDigest(TAG_TRANSACTION, transaction)) return "the record names another transaction";
    if (core.verdict !== verdict) return `the record does not say ${verdict}`;
    if (core_digest !== taggedDigest(TAG_CORE, core)) return "the record's core_digest does not match its core";
  } catch (err) {
    return `the record cannot be read: ${String(err)}`;
  }
  return null;
}

// ----------------------------------------------------------------- registration

export interface AgentIdentity {
  did: string;
  publicKeyHex: string;
  /** PKCS#8 DER, base64. Stays in the Paperclip instance. */
  privateKeyPkcs8: string;
  platform: string;
  registeredAt: string;
}

function leadingZeroBits(digest: Buffer): number {
  let n = 0;
  for (const byte of digest) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/** In slices, so that checks and timers run in between; ends with an error when `signal` aborts. */
export async function solvePow(seed: string, bits: number, signal?: AbortSignal): Promise<string> {
  for (let i = 0; ; i++) {
    if (i % 4096 === 4095) {
      await nextTurn();
      signal?.throwIfAborted();
    }
    const nonce = i.toString(16);
    const d = createHash("sha256").update(seed + nonce, "ascii").digest();
    if (leadingZeroBits(d) >= bits) return nonce;
  }
}

function rawPublicKeyHex(pub: KeyObject): string {
  const der = pub.export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32)).toString("hex");
}

/**
 * MolTrust refused a registration with HTTP 429. The keyless routes are
 * limited per source IP (register-pop 30/hour, register-challenge 60/minute),
 * so one Paperclip instance shares one budget across all its companies.
 * `retryAfterMs` is the server's Retry-After, or null when it sent none.
 */
export class RateLimitedError extends Error {
  constructor(
    readonly route: string,
    readonly retryAfterMs: number | null,
  ) {
    super(`${route} answered HTTP 429 (rate limited)`);
    this.name = "RateLimitedError";
  }
}

/** Retry-After as delay-seconds or HTTP date; null when absent or unreadable. */
export function retryAfterMs(res: Response, now: Date = new Date()): number | null {
  const v = res.headers.get("retry-after");
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

export interface RegisterOptions {
  apiUrl: string;
  platform: string;
  fetch: FetchLike;
  now?: () => Date;
}

/**
 * Register one DID through the keyless proof-of-possession route:
 * GET /identity/register-challenge, then POST /identity/register-pop.
 * The private key never leaves this process. The display name carries no
 * Paperclip data (company or agent names), only part of the public key.
 */
export async function registerAgent(opts: RegisterOptions): Promise<AgentIdentity> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = rawPublicKeyHex(publicKey);
  const now = opts.now ?? (() => new Date());
  const signal = AbortSignal.timeout(REGISTER_TIMEOUT_MS);
  const chRes = await opts.fetch(`${opts.apiUrl}/identity/register-challenge`, { signal });
  if (chRes.status === 429) throw new RateLimitedError("register-challenge", retryAfterMs(chRes, now()));
  if (!chRes.ok) throw new Error(`register-challenge answered HTTP ${chRes.status}`);
  const ch = (await chRes.json()) as { challenge: string; pow?: { seed?: string; difficulty_bits?: number } };
  const seed = ch.pow?.seed ?? ch.challenge.split(".", 1)[0]!;
  const nonce = await solvePow(seed, Number(ch.pow?.difficulty_bits ?? 0), signal);
  const signature = sign(null, Buffer.from(ch.challenge, "ascii"), privateKey).toString("base64url");
  const body = {
    public_key: pub,
    challenge: ch.challenge,
    signature,
    pow_nonce: nonce,
    display_name: `paperclip-agent-${pub.slice(0, 12)}`,
    platform: opts.platform,
    source: SOURCE,
    framework: "paperclip",
  };
  const res = await opts.fetch(`${opts.apiUrl}/identity/register-pop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": `${SOURCE}` },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 429) throw new RateLimitedError("register-pop", retryAfterMs(res, now()));
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`register-pop answered HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const doc = (await res.json()) as { did?: string };
  if (!doc.did) throw new Error("register-pop answered without a DID");
  return {
    did: doc.did,
    publicKeyHex: pub,
    privateKeyPkcs8: Buffer.from(privateKey.export({ format: "der", type: "pkcs8" })).toString("base64"),
    platform: opts.platform,
    registeredAt: now().toISOString(),
  };
}

/** Load a stored key, for callers that sign later requests with the agent's key. */
export function privateKeyFrom(identity: AgentIdentity): KeyObject {
  return createPrivateKey({ key: Buffer.from(identity.privateKeyPkcs8, "base64"), format: "der", type: "pkcs8" });
}

export function isHex(s: string): boolean {
  return HEX_RE.test(s);
}

// --------------------------------------------------------------------- mandate

export interface MandateInput {
  companyId: string;
  budgetCents: number;
  currency: string;
  allowedActions: string[];
  validFrom: number;
  validUntil: number;
}

export interface CompanyMandate {
  profile: string;
  subject: { platform: "paperclip"; company_id: string };
  budget: { amount_cents: number; currency: string };
  validity: { not_before: number; not_after: number };
  grants: Array<{
    action_binding: string;
    type_fields: string[];
    disposition: "allow";
    constraints: Array<{ type: "range"; field: string; lo: number; hi: number }>;
  }>;
}

/**
 * The company budget as an AAE mandate: one allow grant per permitted action,
 * each bound by three closed integer ranges the kernel checks without a clock:
 * the single amount, the running total after this spend, and the time of the
 * request inside the mandate's lifetime. An action without a grant is denied,
 * so an empty action list gives a mandate that permits nothing.
 */
export function buildMandate(input: MandateInput): CompanyMandate {
  if (!Number.isSafeInteger(input.budgetCents) || input.budgetCents < 0) {
    throw new Error("budgetCents must be a non-negative safe integer");
  }
  const verbs = [...new Set(input.allowedActions.map((v) => v.trim()).filter(Boolean))].sort();
  const constraints = [
    { type: "range" as const, field: "amount_cents", lo: 1, hi: input.budgetCents },
    { type: "range" as const, field: "spent_after_cents", lo: 0, hi: input.budgetCents },
    { type: "range" as const, field: "requested_at", lo: input.validFrom, hi: input.validUntil },
  ];
  return {
    profile: MANDATE_PROFILE,
    subject: { platform: "paperclip", company_id: input.companyId },
    budget: { amount_cents: input.budgetCents, currency: input.currency },
    validity: { not_before: input.validFrom, not_after: input.validUntil },
    grants: verbs.map((verb) => ({
      action_binding: actionDigest({ verb, currency: input.currency }),
      type_fields: ["verb", "currency"],
      disposition: "allow" as const,
      constraints,
    })),
  };
}

export interface SpendTransaction {
  action: { verb: string; currency: string };
  amount_cents: number;
  spent_after_cents: number;
  requested_at: number;
  counterparty?: string;
}

// ----------------------------------------------------------------------- check

export interface Verdict {
  verdict: "PERMIT" | "DENY" | "PENDING";
  reason: string;
  coreDigest: string | null;
  fromServer: boolean;
  trace?: unknown;
}

/**
 * Headers that sign a request with the agent's key: an HTTP Message Signature
 * (RFC 9421) over "@method", "@path", "x-moltrust-did" and "content-digest",
 * Ed25519, with a Content-Digest (RFC 9530, sha-256) over the exact body. This
 * is the profile MolTrust checks (app/enforcement/request_signature.py in
 * moltrust-api). The key in force of a freshly registered agent is `#key-1`.
 */
export function signedRequestHeaders(opts: {
  identity: AgentIdentity;
  method: string;
  url: string;
  body: string;
  created?: number;
  nonce?: string;
}): Record<string, string> {
  const did = opts.identity.did;
  const path = new URL(opts.url).pathname;
  const created = opts.created ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const digest = `sha-256=:${createHash("sha256").update(opts.body, "utf8").digest("base64")}:`;
  const params =
    `("@method" "@path" "x-moltrust-did" "content-digest")` +
    `;created=${created};nonce="${nonce}";keyid="${did}#key-1";alg="ed25519"`;
  const base = [
    `"@method": ${opts.method.toUpperCase()}`,
    `"@path": ${path}`,
    `"x-moltrust-did": ${did}`,
    `"content-digest": ${digest}`,
    `"@signature-params": ${params}`,
  ].join("\n");
  const sig = sign(null, Buffer.from(base, "utf8"), privateKeyFrom(opts.identity)).toString("base64");
  return {
    "X-MolTrust-DID": did,
    "Content-Digest": digest,
    "Signature-Input": `sig1=${params}`,
    Signature: `sig1=:${sig}:`,
  };
}

/**
 * POST /enforce/check. Fail-closed like moltrust-enforce: only a 200 that was
 * read and says PERMIT is a PERMIT; transport errors, other statuses, a wrong
 * shape or an unknown verdict are DENY. So is a PERMIT whose record is not about
 * the mandate and the transaction sent here (recordProblem).
 *
 * With the agent's identity the request is signed with its key, so MolTrust
 * counts the check under the agent's DID. `X-MolTrust-DID` alone proves
 * nothing; since 17.12.2026 MolTrust counts such a check under the client
 * address, shared by every agent of the instance.
 */
export async function checkSpend(opts: {
  apiUrl: string;
  did: string | null;
  identity?: AgentIdentity | null;
  mandate: CompanyMandate;
  transaction: SpendTransaction;
  fetch: FetchLike;
}): Promise<Verdict> {
  const url = `${opts.apiUrl}/enforce/check`;
  const requestBody = JSON.stringify({ mandate: opts.mandate, transaction: opts.transaction });
  let headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.identity && opts.identity.did === opts.did) {
    try {
      headers = { ...headers, ...signedRequestHeaders({ identity: opts.identity, method: "POST", url, body: requestBody }) };
    } catch (err) {
      return { verdict: "DENY", reason: `enforce check not signed: ${String(err)}`, coreDigest: null, fromServer: false };
    }
  } else if (opts.did) {
    headers["X-MolTrust-DID"] = opts.did;
  }
  let res: Response;
  try {
    res = await opts.fetch(url, {
      method: "POST",
      headers,
      body: requestBody,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    return { verdict: "DENY", reason: `enforce check unreachable: ${String(err)}`, coreDigest: null, fromServer: false };
  }
  if (res.status !== 200) {
    return { verdict: "DENY", reason: `enforce check answered HTTP ${res.status}`, coreDigest: null, fromServer: false };
  }
  let body: { verdict?: unknown; reason?: unknown; trace?: unknown; record?: { core?: unknown; core_digest?: unknown } };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { verdict: "DENY", reason: "enforce check answered no JSON", coreDigest: null, fromServer: false };
  }
  const v = body?.verdict;
  if (v !== "PERMIT" && v !== "DENY" && v !== "PENDING") {
    return { verdict: "DENY", reason: "enforce check answered an unknown verdict", coreDigest: null, fromServer: false };
  }
  // What was sent is the JSON text: compare against its values, not against the objects.
  const sent = JSON.parse(requestBody) as { mandate: unknown; transaction: unknown };
  const problem = recordProblem(body.record, sent.mandate, sent.transaction, v);
  if (problem && v === "PERMIT") {
    return { verdict: "DENY", reason: `enforce check answered PERMIT, but ${problem}`, coreDigest: null, fromServer: false };
  }
  return {
    verdict: v,
    reason: typeof body.reason === "string" ? body.reason : "",
    // Only the digest of a record about this check (docs/invariants/logged-digest-names-this-check.md).
    coreDigest: !problem && typeof body.record?.core_digest === "string" ? body.record.core_digest : null,
    fromServer: true,
    trace: body.trace,
  };
}
