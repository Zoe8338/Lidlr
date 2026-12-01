// Strict runtime validation for the machine-to-machine ingestion endpoints
// (POST /api/crawl, POST /api/leaflets). Pure and framework-free so it can be
// tested offline (scripts/security-check.mjs). Design rules:
// - malformed JSON is an error, never an empty body that implies "crawl all";
// - unknown properties are rejected;
// - countries and brands must be known supported values;
// - an explicit scope (countries or all:true) is REQUIRED — a missing
//   parameter can never silently trigger an all-country, all-brand crawl.

export const MAX_BODY_BYTES = 64 * 1024;
const MAX_COUNTRIES = 60;
const MAX_BRANDS = 40;
const CC_RE = /^[A-Z]{2}$/;
const SLUG_RE = /^[a-z0-9-]{1,40}$/;

export type CrawlRequestBody = {
  countries: string[];
  all: boolean;
  brands?: string[];
  maxItemsPerBrand?: number;
  alerts: boolean;
  leaflets: boolean;
  manuals: boolean;
};

export type LeafletsRequestBody = {
  countries: string[];
  all: boolean;
  downloadPdf: boolean;
};

export type ParseResult<T> = { ok: true; body: T } | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseCountries(v: unknown, known: ReadonlySet<string>): string[] | string {
  if (!Array.isArray(v)) return "countries must be an array of two-letter country codes";
  if (v.length > MAX_COUNTRIES) return `countries accepts at most ${MAX_COUNTRIES} entries`;
  const out: string[] = [];
  for (const c of v) {
    if (typeof c !== "string") return "countries must contain strings only";
    const cc = c.trim().toUpperCase();
    if (!CC_RE.test(cc)) return `invalid country code: ${c.slice(0, 8)}`;
    if (!known.has(cc)) return `unsupported country code: ${cc}`;
    if (!out.includes(cc)) out.push(cc);
  }
  return out;
}

function parseBrands(v: unknown, known: ReadonlySet<string>): string[] | string {
  if (!Array.isArray(v)) return "brands must be an array of brand slugs";
  if (v.length > MAX_BRANDS) return `brands accepts at most ${MAX_BRANDS} entries`;
  const out: string[] = [];
  for (const b of v) {
    if (typeof b !== "string") return "brands must contain strings only";
    const slug = b.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) return `invalid brand slug: ${b.slice(0, 40)}`;
    if (!known.has(slug)) return `unsupported brand: ${slug}`;
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

function unknownKey(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) return `unexpected property: ${k.slice(0, 40)}`;
  }
  return null;
}

// Parses + validates a /api/crawl body. Throws nothing; returns a typed error
// message the route maps to HTTP 400 (generic wording client-side).
export function parseCrawlBody(
  raw: string,
  knownCountries: readonly string[],
  knownBrands: readonly string[],
): ParseResult<CrawlRequestBody> {
  if (raw.length > MAX_BODY_BYTES) return { ok: false, error: "body too large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed JSON" };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "body must be a JSON object" };
  const bad = unknownKey(parsed, ["countries", "all", "brands", "maxItemsPerBrand", "alerts", "leaflets", "manuals"]);
  if (bad) return { ok: false, error: bad };

  const all = parsed.all ?? false;
  if (typeof all !== "boolean") return { ok: false, error: "all must be a boolean" };

  let countries: string[];
  if (parsed.countries === undefined) {
    if (!all) return { ok: false, error: "scope required: provide countries or all:true" };
    countries = [];
  } else {
    const c = parseCountries(parsed.countries, new Set(knownCountries));
    if (typeof c === "string") return { ok: false, error: c };
    if (!c.length) return { ok: false, error: "scope required: provide countries or all:true" };
    if (all) return { ok: false, error: "provide either countries or all:true, not both" };
    countries = c;
  }

  let brands: string[] | undefined;
  if (parsed.brands !== undefined) {
    const b = parseBrands(parsed.brands, new Set(knownBrands));
    if (typeof b === "string") return { ok: false, error: b };
    brands = b;
  }

  let maxItemsPerBrand: number | undefined;
  if (parsed.maxItemsPerBrand !== undefined) {
    if (typeof parsed.maxItemsPerBrand !== "number" || !Number.isInteger(parsed.maxItemsPerBrand)) {
      return { ok: false, error: "maxItemsPerBrand must be an integer" };
    }
    if (parsed.maxItemsPerBrand < 1 || parsed.maxItemsPerBrand > 10_000) {
      return { ok: false, error: "maxItemsPerBrand must be between 1 and 10000" };
    }
    maxItemsPerBrand = parsed.maxItemsPerBrand;
  }

  for (const flag of ["alerts", "leaflets", "manuals"] as const) {
    if (parsed[flag] !== undefined && typeof parsed[flag] !== "boolean") {
      return { ok: false, error: `${flag} must be a boolean` };
    }
  }

  return {
    ok: true,
    body: {
      countries,
      all,
      brands,
      maxItemsPerBrand,
      alerts: (parsed.alerts as boolean | undefined) ?? true,
      leaflets: (parsed.leaflets as boolean | undefined) ?? false,
      manuals: (parsed.manuals as boolean | undefined) ?? false,
    },
  };
}

// Parses + validates a /api/leaflets body.
export function parseLeafletsBody(
  raw: string,
  knownCountries: readonly string[],
): ParseResult<LeafletsRequestBody> {
  if (raw.length > MAX_BODY_BYTES) return { ok: false, error: "body too large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed JSON" };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "body must be a JSON object" };
  const bad = unknownKey(parsed, ["countries", "all", "downloadPdf"]);
  if (bad) return { ok: false, error: bad };

  const all = parsed.all ?? false;
  if (typeof all !== "boolean") return { ok: false, error: "all must be a boolean" };
  if (parsed.downloadPdf !== undefined && typeof parsed.downloadPdf !== "boolean") {
    return { ok: false, error: "downloadPdf must be a boolean" };
  }

  let countries: string[];
  if (parsed.countries === undefined) {
    if (!all) return { ok: false, error: "scope required: provide countries or all:true" };
    countries = [];
  } else {
    const c = parseCountries(parsed.countries, new Set(knownCountries));
    if (typeof c === "string") return { ok: false, error: c };
    if (!c.length) return { ok: false, error: "scope required: provide countries or all:true" };
    if (all) return { ok: false, error: "provide either countries or all:true, not both" };
    countries = c;
  }

  return { ok: true, body: { countries, all, downloadPdf: (parsed.downloadPdf as boolean | undefined) ?? true } };
}
