// Translation via the bundled, fully self-hosted Bergamot sidecar (Mozilla
// Firefox Translations engine — docker-compose "bergamot" service): no
// external requests, no API keys, no rate limits. Models come from Mozilla's
// official model registry, are checksum-verified and persist in a Docker
// volume.
//
// The documented /v1/translate contract takes exactly ONE text per request
// ({ from, to, text } -> { result }); multi-text workloads are fanned out
// here with bounded concurrency. "auto" source detection is never used —
// every call passes an explicit source language.
//
// Successful translations are cached persistently (TranslationCache table)
// under an identity covering engine + model version + language pair + source
// text hash. Failures are never cached — originals are kept and retried by
// later passes.
import { prisma } from "./db.ts";
import { cacheKey, sourceHash, TARGET_LANG } from "./langs.ts";

const SERVICE_URL = process.env.TRANSLATION_SERVICE_URL?.trim().replace(/\/$/, "") || "";
const ENGINE = "bergamot";
const ENGINE_VERSION = "0.6.0";
const TARGET = TARGET_LANG;
// parallel in-flight requests to the sidecar (each maps to one CPU-bound
// inference inside one resident worker per language pair)
const MAX_CONCURRENCY = Math.max(1, Number(process.env.TRANSLATION_MAX_CONCURRENCY || 4));
const TIMEOUT_MS = Math.max(2000, Number(process.env.TRANSLATION_TIMEOUT_MS || 30000));
const RETRY_DELAYS_MS = (process.env.TRANSLATION_RETRY_DELAYS_MS || "2000,8000,30000")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n >= 0)
  .slice(0, 5);
const MAX_TEXT = 5000;

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// ---- status + error surfacing ----------------------------------------------

export type TranslateStatus = "ok" | "cache" | "english" | "empty" | "unsupported" | "failed" | "disabled";

export type TranslateOutcome = {
  result: string | null;
  status: TranslateStatus;
  from: string;
};

let lastError: string | null = null;
// sticky variant: never auto-cleared by a later success, so a batch report at
// the end of a run can still name the error that failed its earlier rows
let lastStickyError: string | null = null;
let lastErrorAt: number | null = null;
let lastSuccessAt: number | null = null;
let consecutiveTransientFails = 0;
let suspendedUntil = 0;

const g = globalThis as unknown as {
  __lidlrTrStats?: { ok: number; cacheHits: number; failures: number; unsupported: number };
};
const stats = (g.__lidlrTrStats ??= { ok: 0, cacheHits: 0, failures: 0, unsupported: 0 });

export function translationEnabled(): boolean {
  return process.env.AUTO_TRANSLATE === "1" && Boolean(SERVICE_URL);
}

export function serviceUrl(): string {
  return SERVICE_URL;
}

// last reason a service request failed — survives later successes so
// batch-job reports can name the error even when later rows hit the cache
export function lastServiceError(): string | null {
  return lastStickyError ?? lastError;
}

export function translationStats() {
  return {
    ...stats,
    lastSuccessAt: lastSuccessAt ? new Date(lastSuccessAt) : null,
    lastFailureAt: lastErrorAt ? new Date(lastErrorAt) : null,
    lastError,
    breakerSuspendedUntil: suspendedUntil ? new Date(suspendedUntil) : null,
  };
}

function noteFailure(message: string) {
  const msg = message.slice(0, 300);
  lastError = msg;
  lastStickyError = msg;
  lastErrorAt = Date.now();
  stats.failures++;
}

function noteSuccess() {
  lastError = null;
  lastSuccessAt = Date.now();
  consecutiveTransientFails = 0;
}

// ---- language metadata (/v1/languages) -------------------------------------

export type PairInfo = {
  from: string;
  to: string;
  architecture: string | null;
  releaseStatus: string | null;
  modelVersion: string;
  ready: boolean;
};

export type ServiceLanguages = {
  engine: string;
  engineVersion: string;
  target: string;
  phase: string | null;
  pairs: PairInfo[];
};

type LangCache = { at: number; info: ServiceLanguages | null };
const gLang = globalThis as unknown as { __lidlrTrLangs?: LangCache };
const LANG_TTL_MS = 60_000;

function invalidateLanguages() {
  gLang.__lidlrTrLangs = undefined;
}

async function serviceFetch(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  return fetch(`${SERVICE_URL}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export async function serviceLanguages(force = false): Promise<ServiceLanguages | null> {
  if (!SERVICE_URL) return null;
  const cached = gLang.__lidlrTrLangs;
  if (!force && cached && Date.now() - cached.at < LANG_TTL_MS) return cached.info;
  try {
    const [langsRes, healthRes] = await Promise.all([
      serviceFetch("/v1/languages", undefined, 4000),
      serviceFetch("/health", undefined, 4000).catch(() => null),
    ]);
    if (!langsRes.ok) throw new Error(`HTTP ${langsRes.status} from /v1/languages`);
    const info = (await langsRes.json()) as ServiceLanguages;
    let phase: string | null = null;
    if (healthRes?.ok) {
      try {
        phase = ((await healthRes.json()) as { phase?: string }).phase ?? null;
      } catch {
        phase = null;
      }
    }
    const out = { ...info, phase };
    gLang.__lidlrTrLangs = { at: Date.now(), info: out };
    return out;
  } catch (e) {
    lastError = `translation service unreachable (${e instanceof Error ? e.message : e}) — is the lidlr-translate container up?`;
    lastStickyError = lastError;
    gLang.__lidlrTrLangs = { at: Date.now(), info: null };
    return null;
  }
}

function modelVersionFor(langs: ServiceLanguages | null, from: string): string | null {
  const pair = langs?.pairs.find((p) => p.from === from && p.to === TARGET);
  return pair?.modelVersion ?? null;
}

// ---- bounded concurrency ----------------------------------------------------

let inFlight = 0;
const waiters: (() => void)[] = [];
async function acquireSlot() {
  if (inFlight < MAX_CONCURRENCY) {
    inFlight++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  inFlight++;
}
function releaseSlot() {
  inFlight--;
  waiters.shift()?.();
}

// ---- single request with retries -------------------------------------------

type RawResult = { result: string | null; code: "ok" | "unsupported" | "failed" };

// one /v1/translate call, with retry/backoff for transient errors only.
// unsupported_pair (404) is a permanent answer for this pair and is returned
// as such — the caller keeps the original text and the pair shows up in
// diagnostics instead of being retried forever.
// a 503 model_loading (sidecar downloading/spawning a pair — startup or lazy
// load) gets its own patient window: booting a sidecar takes minutes, and the
// normal 2/8/30 s retry budget would give up long before the model is ready
const MODEL_LOADING_WAIT_MS = Math.max(
  60_000,
  Number(process.env.TRANSLATION_MODEL_LOADING_WAIT_MS || 5 * 60_000),
);

async function requestOnce(text: string, from: string): Promise<RawResult> {
  let lastCode: RawResult["code"] = "failed";
  let modelLoadingMs = 0;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (Date.now() < suspendedUntil) return { result: null, code: "failed" };
    let r: Response;
    try {
      r = await serviceFetch(
        "/v1/translate",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ from, to: TARGET, text }),
        },
        TIMEOUT_MS,
      );
    } catch (e) {
      lastCode = "failed";
      noteFailure(`translation service request failed (${e instanceof Error ? e.message : e})`);
      consecutiveTransientFails++;
      if (tripBreaker()) return { result: null, code: lastCode };
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return { result: null, code: lastCode };
    }
    if (r.ok) {
      const j = (await r.json().catch(() => null)) as { result?: unknown } | null;
      const result = typeof j?.result === "string" ? j.result.trim() : null;
      if (result) {
        noteSuccess();
        return { result, code: "ok" };
      }
      noteFailure("translation service returned an unexpected response shape");
      return { result: null, code: "failed" };
    }
    if (r.status === 404) {
      const j = (await r.json().catch(() => null)) as { error?: { code?: string } } | null;
      if (j?.error?.code === "unsupported_pair") {
        stats.unsupported++;
        return { result: null, code: "unsupported" };
      }
    }
    // 5xx/429 = transient (sidecar busy or still loading); other 4xx = permanent
    if (r.status >= 500 || r.status === 429) {
      const j = (await r.json().catch(() => null)) as { error?: { code?: string } } | null;
      const modelLoading = j?.error?.code === "model_loading";
      lastCode = "failed";
      noteFailure(`HTTP ${r.status} from translation service${modelLoading ? " (model loading — keeping retrying)" : ""}`);
      if (modelLoading && modelLoadingMs < MODEL_LOADING_WAIT_MS) {
        // expected during sidecar boot / lazy loads — do not trip the breaker
        modelLoadingMs += 10_000;
        await sleep(10_000);
        attempt--;
        continue;
      }
      if (!modelLoading) {
        consecutiveTransientFails++;
        if (tripBreaker()) return { result: null, code: lastCode };
      }
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return { result: null, code: lastCode };
    }
    noteFailure(`HTTP ${r.status} from translation service`);
    return { result: null, code: "failed" };
  }
  return { result: null, code: lastCode };
}

function tripBreaker(): boolean {
  const threshold = Math.max(1, Number(process.env.TRANSLATION_BREAKER_THRESHOLD || 8));
  if (consecutiveTransientFails >= threshold) {
    const suspendMs = Math.max(1000, Number(process.env.TRANSLATION_BREAKER_SUSPEND_MS || 10 * 60 * 1000));
    suspendedUntil = Date.now() + suspendMs;
    console.warn(
      "[translate] translation service unavailable — suspending requests for 10 min; originals are kept and retried by later passes.",
    );
    return true;
  }
  return false;
}

// ---- public API -------------------------------------------------------------
// Language-aware core. Every function takes an explicit source language;
// English source text is returned unchanged without touching the service.

export async function translateOne(text: string, from: string): Promise<TranslateOutcome> {
  const trimmed = (text ?? "").trim();
  const src = (from ?? "").toLowerCase().trim();
  if (!trimmed) return { result: null, status: "empty", from: src };
  if (!translationEnabled()) return { result: null, status: "disabled", from: src };
  if (src === TARGET) return { result: trimmed, status: "english", from: src };
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(src)) {
    return { result: null, status: "unsupported", from: src };
  }

  const langs = await serviceLanguages();
  const modelVersion = modelVersionFor(langs, src);
  if (!modelVersion) {
    // pair not loaded / service unreachable: a definitive answer from the
    // languages endpoint means unsupported, anything else is a failure
    const pair = langs?.pairs.find((p) => p.from === src && p.to === TARGET);
    if (pair && !pair.ready) return { result: null, status: "failed", from: src };
    if (langs && !pair) return { result: null, status: "unsupported", from: src };
    return { result: null, status: "failed", from: src };
  }

  const key = cacheKey({ engine: ENGINE, engineVersion: ENGINE_VERSION, modelVersion, from: src, to: TARGET, text: trimmed });
  try {
    const hit = await prisma.translationCache.findUnique({ where: { key }, select: { result: true } });
    if (hit) {
      stats.cacheHits++;
      return { result: hit.result, status: "cache", from: src };
    }
  } catch {
    // cache read failure must not break translation
  }

  const raw = await requestOnce(trimmed.slice(0, MAX_TEXT), src);
  if (raw.code === "ok" && raw.result) {
    try {
      await prisma.translationCache.create({
        data: {
          key,
          engine: ENGINE,
          engineVersion: ENGINE_VERSION,
          modelVersion,
          sourceLang: src,
          targetLang: TARGET,
          sourceHash: sourceHash(trimmed),
          result: raw.result,
        },
      }).catch(() => null);
    } catch {
      // cache write failure must not break translation
    }
    stats.ok++;
    return { result: raw.result, status: "ok", from: src };
  }
  return { result: null, status: raw.code === "unsupported" ? "unsupported" : "failed", from: src };
}

// translate a list of { text, from } items; results are order-aligned.
// Identical (text, from) pairs are translated once.
export async function translateMany(
  items: { text: string; from: string }[],
): Promise<(string | null)[]> {
  const results: (string | null)[] = new Array(items.length).fill(null);
  const byKey = new Map<string, number[]>();
  items.forEach((item, i) => {
    const k = `${(item.from ?? "").toLowerCase()}\u0000${(item.text ?? "").trim()}`;
    const bucket = byKey.get(k);
    if (bucket) bucket.push(i);
    else byKey.set(k, [i]);
  });

  const queue = [...byKey.entries()];
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const idx = cursor++;
      const [k, targets] = queue[idx];
      const sep = k.indexOf("\u0000");
      const from = k.slice(0, sep);
      const text = k.slice(sep + 1);
      const out = await translateOne(text, from);
      for (const t of targets) results[t] = out.result;
    }
  };
  const lanes = Math.min(MAX_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  return results;
}

// Batch helper kept for existing callers: translate N same-language lines,
// returns order-aligned results (null where translation failed).
export async function batchRequestLines(lines: string[], from: string): Promise<(string | null)[]> {
  return translateMany(lines.map((t) => ({ text: t, from })));
}

// dedup -> map helper for title-like fields
export async function translateTitles(titles: string[], from: string): Promise<Map<string, string | null>> {
  const unique = [...new Set(titles.map((t) => (t ?? "").trim()).filter(Boolean))];
  const out = await translateMany(unique.map((t) => ({ text: t, from })));
  const map = new Map<string, string | null>();
  unique.forEach((t, i) => map.set(t, out[i]));
  return map;
}

export async function translateTitle(raw: string, from: string): Promise<string | null> {
  const m = await translateTitles([raw], from);
  return m.get((raw ?? "").trim()) ?? null;
}

export async function translateText(text: string, from: string): Promise<string | null> {
  const out = await translateMany([{ text, from }]);
  return out[0] ?? null;
}

// remove cached results for these source texts + language, so the next pass
// produces a genuinely fresh translation (used by admin force-retranslate)
export async function invalidateTranslations(texts: string[], from: string): Promise<number> {
  const hashes = texts.map((t) => (t ?? "").trim()).filter(Boolean).map((t) => sourceHash(t));
  if (!hashes.length) return 0;
  try {
    const rows = await prisma.translationCache.findMany({
      where: { sourceLang: from.toLowerCase(), targetLang: TARGET, sourceHash: { in: hashes } },
      select: { id: true },
    });
    if (!rows.length) return 0;
    const res = await prisma.translationCache.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    return res.count;
  } catch {
    return 0;
  }
}

export async function cacheStats(): Promise<{ entries: number; byModelVersion: { modelVersion: string; count: number }[] }> {
  const [entries, grouped] = await Promise.all([
    prisma.translationCache.count(),
    prisma.translationCache.groupBy({ by: ["modelVersion"], _count: { _all: true } }),
  ]);
  return {
    entries,
    byModelVersion: grouped.map((g) => ({ modelVersion: g.modelVersion, count: g._count._all })),
  };
}

// aggregate diagnostics for the admin dashboard (never includes secrets)
export async function translationDiagnostics() {
  const langs = await serviceLanguages(true);
  const cache = await cacheStats().catch(() => ({ entries: 0, byModelVersion: [] }));
  const statsNow = translationStats();
  return {
    engine: langs?.engine ?? ENGINE,
    engineVersion: langs?.engineVersion ?? ENGINE_VERSION,
    serviceUrl: SERVICE_URL || "(not configured)",
    configured: translationEnabled(),
    target: TARGET,
    phase: langs?.phase ?? null,
    pairs: langs?.pairs ?? [],
    cache,
    lastSuccessAt: statsNow.lastSuccessAt,
    lastFailureAt: statsNow.lastFailureAt,
    lastError: statsNow.lastError,
  };
}
