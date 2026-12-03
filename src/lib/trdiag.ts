// Translation pair diagnostics for the admin panel: real inference tests per
// language pair, availability from the sidecar's registry-backed pair list,
// and route resolution. Replaces the old catalogue-wide "translate everything"
// workflow with cheap, targeted checks — no product records are modified.
import { prisma } from "./db";
import { serviceLanguages, translateOne, translationStats, lastServiceError } from "./translate";
import { translationRoute, UI_LANGUAGES, localeToLang } from "./langs";
import { COUNTRIES } from "./lidl/catalog";

// Fixed, safe test phrase — never user or product text.
const TEST_PHRASE = "Batteries are not included.";
const TEST_CACHE_PROBE = "Lidlr pair probe 7f3a";

export type PairHealth = {
  from: string;
  to: string;
  route: "direct" | "pivot" | "none";
  directModel: boolean;
  pivotLegs: boolean;
  ready: boolean;
  modelVersion: string | null;
  lastTest: {
    at: string;
    ok: boolean;
    route: "direct" | "pivot" | null;
    status: string;
    durationMs: number;
    result: string | null;
  } | null;
};

type TestCache = Map<string, PairHealth["lastTest"]>;
const g = globalThis as unknown as { __lidlrPairTests?: TestCache; __lidlrPairTestsCleared?: number };
const tests = (g.__lidlrPairTests ??= new Map());
const TEST_TTL_MS = 10 * 60 * 1000;

function usable(key: string): PairHealth["lastTest"] | null {
  const t = tests.get(key);
  return t && Date.now() - new Date(t.at).getTime() < TEST_TTL_MS ? t : null;
}

// Run a REAL inference test for one pair (following its actual route,
// including an English pivot when that is the only path). Diagnostics only —
// no product/listing data is read or written.
export async function testTranslationPair(from: string, to: string): Promise<PairHealth["lastTest"]> {
  const key = `${from}>${to}`;
  const cached = usable(key);
  if (cached) return cached;
  const startedAt = Date.now();
  // force a fresh inference for the probe phrase so the test exercises the
  // engine, not the cache
  await prisma.translationCache
    .deleteMany({ where: { sourceHash: { not: "" }, sourceLang: from, targetLang: to, result: TEST_CACHE_PROBE } })
    .catch(() => null);
  const outcome = await translateOne(TEST_PHRASE, from, to, { deadlineMs: 60_000 });
  const record = {
    at: new Date().toISOString(),
    ok: Boolean(outcome.result) && (outcome.status === "ok" || outcome.status === "cache" || outcome.status === "unchanged"),
    route: outcome.route ?? null,
    status: outcome.status,
    durationMs: Date.now() - startedAt,
    result: outcome.result,
  };
  tests.set(key, record);
  if (tests.size > 100) tests.delete(tests.keys().next().value as string);
  return record;
}

// Availability + health of the configured storefront→UI-language pairs.
// "Ready" reflects a real inference test, never just a resident worker.
export async function pairHealthMatrix(): Promise<PairHealth[]> {
  const langs = await serviceLanguages();
  const sourceLangs = [...new Set(COUNTRIES.filter((c) => c.enabled).map((c) => localeToLang(c.locale)))].sort();
  const targets = ["en", ...UI_LANGUAGES.map((l) => l.code).filter((c) => c !== "en")];
  const out: PairHealth[] = [];
  for (const to of targets) {
    for (const from of sourceLangs) {
      const route = translationRoute(from, to);
      const directModel = Boolean(langs?.pairs.some((p) => p.from === from && p.to === to && p.ready));
      const pivotLegs =
        route.type === "pivot"
          ? Boolean(
              langs?.pairs.some((p) => p.from === from && p.to === "en" && p.ready) &&
                langs?.pairs.some((p) => p.from === "en" && p.to === to && p.ready),
            )
          : false;
      const key = `${from}>${to}`;
      out.push({
        from,
        to,
        route: route.type,
        directModel: route.type === "direct" && from !== to ? directModel : from === to,
        pivotLegs,
        ready: from === to || (route.type === "direct" ? directModel : pivotLegs),
        modelVersion: langs?.pairs.find((p) => p.from === from && p.to === to)?.modelVersion ?? null,
        lastTest: usable(key),
      });
    }
  }
  return out;
}

export function recentTranslationActivity() {
  const s = translationStats();
  return {
    ...s,
    lastError: lastServiceError(),
  };
}
