// Translation via the bundled, fully self-hosted LibreTranslate sidecar
// (docker-compose "libretranslate" service): no external requests, no rate
// limits, no API keys. Models auto-download on first start and persist in
// the lt-models volume.
//
// Failures degrade silently: originals are kept and retried by later passes,
// and the 24 h reconcile double-check re-verifies stored values.

const TARGET = process.env.TRANSLATE_TARGET || "en";
const CACHE = new Map<string, string | null>();
// batch size per request: the sidecar translates items sequentially; 10 short
// titles finish well inside the client timeout on a modest CPU
const BATCH = 10;
let lastWarn = 0;

// last reason a sidecar request failed (null while requests succeed) —
// surfaced by callers (translate-everything probe, health checks)
let lastSidecarError: string | null = null;
export function sidecarError(): string | null {
  return lastSidecarError;
}

const LIBRE_URL = process.env.LIBRETRANSLATE_URL?.trim().replace(/\/$/, "");
const LIBRE_KEY = process.env.LIBRETRANSLATE_API_KEY?.trim() || undefined;

export function translationEnabled() {
  return process.env.AUTO_TRANSLATE === "1" && Boolean(LIBRE_URL);
}

function warnOnce(msg: string) {
  const now = Date.now();
  if (now - lastWarn > 60000) {
    console.warn(`[translate] ${msg}`);
    lastWarn = now;
  }
}

// LibreTranslate /translate: { q: string | string[], source, target, format: "text" }
// -> { translatedText: string | string[] }
function parseLibre(j: unknown, perLine: number): string[] | null {
  const t = (j as { translatedText?: unknown } | null)?.translatedText;
  if (Array.isArray(t) && t.length === perLine && t.every((x) => typeof x === "string")) {
    return (t as string[]).map((s) => s.trim());
  }
  if (typeof t === "string") {
    const parts = t.split("\n").map((s) => s.trim()).filter(Boolean);
    return parts.length === perLine ? parts : null;
  }
  return null;
}

async function libreOnce(q: string[]): Promise<string[]> {
  let r: Response;
  try {
    r = await fetch(`${LIBRE_URL}/translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        q,
        source: "auto",
        target: TARGET,
        format: "text",
        ...(LIBRE_KEY ? { api_key: LIBRE_KEY } : {}),
      }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    lastSidecarError = `${LIBRE_URL} unreachable (${e instanceof Error ? e.message : e}) — is the lidlr-translate container up?`;
    throw e;
  }
  if (r.status === 429 || r.status >= 500) {
    lastSidecarError = `HTTP ${r.status} from ${LIBRE_URL}`;
    throw Object.assign(new Error(`http:${r.status}`), { rate: true });
  }
  if (!r.ok) {
    lastSidecarError = `HTTP ${r.status} from ${LIBRE_URL}`;
    throw Object.assign(new Error(`http:${r.status}`), { rate: false });
  }
  const out = parseLibre(await r.json(), q.length);
  if (out) {
    lastSidecarError = null;
    return out;
  }
  throw Object.assign(new Error("shape"), { rate: false });
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

let pace = 800;
const WAITS = [5000, 15000, 60000, 300000];

// circuit breaker: if the sidecar is down/starting up (model downloads take a
// while on first boot), stop hammering it for a while; originals are kept and
// retried by later passes
let consecutiveFails = 0;
let suspendedUntil = 0;
const BREAKER_TRIP = 10;
const BREAKER_COOLDOWN_MS = 10 * 60 * 1000;

async function withRetries(
  q: string[],
  keepOriginal: string,
): Promise<string[] | null> {
  if (!LIBRE_URL) {
    warnOnce(
      `no translation sidecar \u2014 set LIBRETRANSLATE_URL (docker-compose bundles and starts one automatically). ${keepOriginal}`,
    );
    return null;
  }
  if (Date.now() < suspendedUntil) return null;
  let shapeFails = 0;
  for (let attempt = 0; attempt < WAITS.length; attempt++) {
    try {
      const out = await libreOnce(q);
      pace = Math.max(800, Math.floor(pace / 2));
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
            warnOnce(`unexpected response shape \u2014 ${keepOriginal}`);
            return null;
          }
          await sleep(2000);
          continue;
        }
        if (attempt >= 1) {
          warnOnce(`translation request failed (${e instanceof Error ? e.message : e}) \u2014 ${keepOriginal}`);
          return null;
        }
        await sleep(5000);
        continue;
      }
      consecutiveFails++;
      if (consecutiveFails >= BREAKER_TRIP) {
        suspendedUntil = Date.now() + BREAKER_COOLDOWN_MS;
        warnOnce(
          `translation sidecar unavailable \u2014 suspending for 10 min; originals are kept and retried later.`,
        );
        return null;
      }
      const wait = WAITS[Math.min(attempt, WAITS.length - 1)];
      console.warn(`[translate] sidecar busy (attempt ${attempt + 1}) \u2014 retrying in ${Math.round(wait / 1000)}s.`);
      await sleep(wait);
    }
  }
  warnOnce(`sidecar still unavailable after backoff \u2014 ${keepOriginal}`);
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
  const out = await withRetries([t.slice(0, 4000)], "keeping the original text.");
  return out?.[0] ?? null;
}
