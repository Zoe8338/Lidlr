// Shared server-side rate limiter (sliding window).
// Single-process in-memory store with a hard cap on tracked buckets: limits
// are per-instance (this deployment is a single instance on SQLite) and the
// cap stops attacker-controlled unique keys from growing memory without
// bound. If the app is ever scaled to multiple instances, move `buckets` to
// Redis or the database — the hit() API stays the same.

type Bucket = number[];

const MAX_BUCKETS = 10_000;

const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();

function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, times] of buckets) {
    const kept = times.filter((t) => now - t < 3_600_000);
    if (kept.length) buckets.set(key, kept);
    else buckets.delete(key);
  }
}

export type RateResult = { ok: boolean; retryAfterSec: number };

export function hit(key: string, limit: number, windowMs: number): RateResult {
  const now = Date.now();
  sweep(now);
  if (buckets.size >= MAX_BUCKETS && !buckets.has(key)) {
    // Bound memory: drop the oldest bucket to make room.
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  }
  const times = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (times.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - times[0])) / 1000));
    buckets.set(key, times);
    return { ok: false, retryAfterSec };
  }
  times.push(now);
  buckets.set(key, times);
  return { ok: true, retryAfterSec: 0 };
}

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]{2,45}$/;

// Client IP for rate limiting. Only trust X-Forwarded-For when the deployment
// runs behind a trusted reverse proxy that OVERWRITES the header (set
// TRUST_PROXY=1 in that case — a proxy that appends must stay untrusted,
// because appended entries are attacker-controlled). The extracted value must
// parse as an IP; anything else falls back to the shared "direct" bucket,
// which still caps total load without letting clients forge per-IP identities.
export function clientIpFromHeaders(h: Headers): string {
  if (process.env.TRUST_PROXY === "1") {
    const fwd = h.get("x-forwarded-for");
    const first = fwd?.split(",")[0]?.trim();
    if (first && IP_RE.test(first) && !first.includes(":::") && first.length <= 45) {
      // basic octet sanity for IPv4
      if (!first.includes(":") && first.split(".").some((o) => Number(o) > 255)) {
        return "direct";
      }
      return first;
    }
  }
  return "direct";
}

export function limited429(result: RateResult): Response {
  return new Response(JSON.stringify({ error: "Too many requests" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(result.retryAfterSec) },
  });
}
