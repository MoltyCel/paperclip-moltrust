import { createHash } from "node:crypto";
import { canonicalize } from "../src/moltrust.js";

const digest = (tag: string, value: unknown) =>
  "sha256:" + createHash("sha256").update(`aae:enforce-${tag}:v1\u0000` + canonicalize(value), "utf8").digest("hex");

/** The answer of POST /enforce/check for this mandate and transaction, shaped as api.moltrust.ch sent it on 25.12.2026. */
export function answer(verdict: "PERMIT" | "DENY" | "PENDING", mandate: unknown, transaction: unknown, reason = "ok", core: Record<string, unknown> = {}) {
  const c = {
    enforce_version: "3.0",
    mandate_digest: digest("mandate", mandate),
    transaction_digest: digest("transaction", transaction),
    action_digest: digest("action", (transaction as { action: unknown }).action),
    verdict,
    grant_index: verdict === "PERMIT" ? 0 : null,
    trace: [{ predicate: "mandate_present", field: null, value: null, bound: null, result: "PASS" }],
    prev_core_digest: null,
    ...core,
  };
  return { verdict, reason, record: { core: c, core_digest: digest("core", c) } };
}
