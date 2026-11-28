// Translation via the bundled, fully self-hosted Argos Translate sidecar
// (docker/argos.Dockerfile): no external requests, no rate limits, no API
// keys. Argos runs OpenNMT neural models locally; language packages for the
// configured languages auto-install in the sidecar.
//
// Failures degrade silently: originals are kept and retried by later passes,
// and the 24 h reconcile double-check re-verifies stored values.

const TARGET = process.env.TRANSLATE_TARGET || "en";
const CACHE = new Map<string, string | null>();
// batch size per request: the sidecar translates items sequentially; 10 short
// titles finish well inside the client timeout on a modest CPU
const BATCH = 10;
let lastWarn = 0;

const ARGOS_URL = process.env.ARGOS_URL?.trim().replace(/\/$/, "");

export function translationEnabled() {
  return process.env.AUTO_TRANSLATE === "1" && Boolean(ARGOS_URL);
}

function warnOnce(msg: string) {
  const now = Date.now();
  if (now - lastWarn > 60000) {
    console.warn(`[translate] ${msg}`);
    lastWarn = now;
  }
}

async function argosOnce(q: string[] | string): Promise<string[] | string> {
  const r = await fetch(`${ARGOS_URL}/translate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ q, source: "auto", target: TARGET, format: "text" }),
    signal: AbortSignal.timeout(120000),
  });
  if (r.status === 429 || r.status >= 500) throw Object.assign(new Error(`http:${r.status}`), { rate: true });
  if (!r.ok) throw Object.assign(new Error(`http:${r.status}`), { rate: false });
  const j = (await r.json()) as { translatedText?: unknown };
  const t = j?.translatedText;
  const isList = Array.isArray(q);
  if (isList) {
    if (Array.isArray(t) && t.length === q.length && t.every((x) => typeof x === "string")) {
      return (t as string[]).map((s) => s.trim());
    }
    throw Object.assign(new Error("shape"), { rate: false });
  }
  if (typeof t === "string" && t.trim()) return t.trim();
  throw Object.assign(new Error("shape"), { rate: false });
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

let pace = 400;
const WAITS = [5000, 15000, 60000, 300000];

// circuit breaker: if the sidecar is down/starting up (model downloads take a
// while on first boot), stop hammering it for a while; originals are kept and
// retried by later passes
let consecutiveFails = 0;
let suspendedUntil = 0;
const BREAKER_TRIP = 10;
const BREAKER_COOLDOWN_MS = 10 * 60 * 1000;

async function withRetries(
  q: string[] | string,
  keepOriginal: string,
): Promise<string[] | string | null> {
  if (!ARGOS_URL) {
    warnOnce(
      `no translation sidecar — set ARGOS_URL (docker-compose bundles and starts one automatically). ${keepOriginal}`,
    );
    return null;
  }
  if (Date.now() < suspendedUntil) return null;
  let shapeFails = 0;
  for (let attempt = 0; attempt < WAITS.length; attempt++) {
    try {
      const out = await argosOnce(q);
      pace = Math.max(400, Math.floor(pace / 2));
      consecutiveFails = 0;
      return out;
    } catch (e: unknown) {
      // timeouts count as rate-limited: a busy sidecar (CPU-bound, possibly
      // still downloading models) is worth waiting for
      const rate =
        (e as { rate?: boolean })?.rate === true ||
        (e instanceof Error && /abort|timeout|terminated/i.test(e.message));
      if (!rate) {
        if (e instanceof Error && e.message === "shape") {
          if (++shapeFails >= 2) {
            warnOnce(`unexpected response shape — ${keepOriginal}`);
            return null;
          }
          await sleep(2000);
          continue;
        }
        if (attempt >= 1) {
          warnOnce(`translation request failed (${e instanceof Error ? e.message : e}) — ${keepOriginal}`);
          return null;
        }
        await sleep(5000);
        continue;
      }
      consecutiveFails++;
      if (consecutiveFails >= BREAKER_TRIP) {
        suspendedUntil = Date.now() + BREAKER_COOLDOWN_MS;
        warnOnce(
          `translation sidecar unavailable — suspending for 10 min; originals are kept and retried later.`,
        );
        return null;
      }
      const wait = WAITS[Math.min(attempt, WAITS.length - 1)];
      console.warn(`[translate] sidecar busy (attempt ${attempt + 1}) — retrying in ${Math.round(wait / 1000)}s.`);
      await sleep(wait);
    }
  }
  warnOnce(`sidecar still unavailable after backoff — ${keepOriginal}`);
  return null;
}

export async function batchRequestLines(lines: string[]): Promise<string[] | null> {
  return (await withRetries(
    lines.map((t) => t.slice(0, 300)),
    "keeping original titles; they will be retried on the next run.",
  )) as string[] | null;
}

export async function translateTitles(titles: string[]): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  if (!translationEnabled()) return result;

  const pending: string[] = [];
  const seen = new Set<string>();
  for (const t of titles) {
    const key = (t ?? "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (CACHE.has(key)) result.set(key, CACHE.get(key) ?? null);
    else pending.push(key);
  }

  for (let i = 0; i < pending.length; i += BATCH) {
    const chunk = pending.slice(i, i + BATCH);
    const out = await batchRequestLines(chunk);
    if (out) {
      chunk.forEach((t, k) => {
        const v = out[k]?.trim() || null;
        CACHE.set(t, v);
        result.set(t, v);
      });
    } else {
      for (const t of chunk) {
        CACHE.set(t, null);
        result.set(t, null);
      }
    }
    if (i + BATCH < pending.length) await new Promise((r) => setTimeout(r, pace));
  }
  return result;
}

export async function translateTitle(raw: string): Promise<string | null> {
  if (!translationEnabled() || !raw?.trim()) return null;
  const m = await translateTitles([raw]);
  return m.get(raw.trim()) ?? null;
}

export async function translateText(text: string): Promise<string | null> {
  if (!translationEnabled()) return null;
  const t = text.trim();
  if (!t) return null;
  const out = await withRetries(t.slice(0, 4000), "keeping the original text.");
  return typeof out === "string" && out ? out : null;
}
