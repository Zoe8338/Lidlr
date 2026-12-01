import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import https from "node:https";
import type { IncomingMessage } from "node:http";

// Outbound fetches for user- or metadata-influenced URLs (image proxy, leaflet
// and manual PDF downloads, admin "fetch by link"). Centralizes the SSRF
// controls: explicit host allowlist, HTTPS only, no credentials in the URL,
// DNS resolution checked against private/internal ranges, redirects revalidated
// hop by hop, short timeout and a streaming byte cap.
//
// DNS rebinding / TOCTOU: the hostname is resolved ONCE, the address is
// validated, and the TLS connection is pinned to that exact validated address
// (custom lookup) while SNI and certificate verification keep using the
// hostname — the HTTP client never re-resolves the name independently.

export const IMAGE_HOST_SUFFIXES = [
  "lidl.de", "lidl.at", "lidl.fr", "lidl.it", "lidl.es", "lidl.pt", "lidl.nl",
  "lidl.be", "lidl.pl", "lidl.cz", "lidl.sk", "lidl.hu", "lidl.ro", "lidl.bg",
  "lidl.gr", "lidl.ie", "lidl.hr", "lidl.si", "lidl.fi", "lidl.se", "lidl.dk",
  "lidl.lt", "lidl.lv", "lidl.ee", "lidl.cy", "lidl.lu", "lidl.com.mt",
  "lidl.ch", "lidl.co.uk", "sit-connect.com",
];

export function hostAllowed(hostname: string, suffixes: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return suffixes.some((s) => h === s || h.endsWith(`.${s}`));
}

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true; // link-local (incl. cloud metadata)
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true; // 192.0.0.0/24
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true; // TEST-NET-1
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true; // 198.18.0.0/15
    if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true; // TEST-NET-2
    if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true; // TEST-NET-3
    if (parts[0] >= 224) return true; // multicast + reserved
    return false;
  }
  if (isIP(ip) === 6) {
    const low = ip.toLowerCase();
    if (low === "::" || low === "::1") return true;
    if (low.startsWith("fe80") || low.startsWith("fc") || low.startsWith("fd")) return true;
    if (low.startsWith("ff")) return true; // multicast
    if (low.startsWith("2001:db8")) return true; // documentation range
    if (low.startsWith("::ffff:")) return isPrivateIp(low.slice(7));
    return false;
  }
  return true;
}

// Resolves the hostname and rejects loopback/private/link-local/metadata
// targets. Returns the validated public address so the caller can pin the
// connection to it (closing the validate-then-re-resolve gap).
async function resolvePublicHost(hostname: string): Promise<{ address: string; family: number }> {
  let records: { address: string; family: number }[];
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SafeFetchError("Host could not be resolved");
  }
  if (!records.length) throw new SafeFetchError("Host could not be resolved");
  for (const r of records) {
    if (isPrivateIp(r.address)) throw new SafeFetchError("Host resolves to a forbidden address");
  }
  return { address: records[0].address, family: records[0].family };
}

export type SafeFetchOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  hostSuffixes: readonly string[];
};

export type SafeFetchResult = { body: Buffer; contentType: string | null; finalUrl: string };

export class SafeFetchError extends Error {}

function parseUrl(raw: string, suffixes: readonly string[]): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError("Invalid URL");
  }
  if (u.protocol !== "https:") throw new SafeFetchError("Only HTTPS URLs are allowed");
  if (u.username || u.password) throw new SafeFetchError("Credentials in URL are not allowed");
  if (u.port && u.port !== "443") throw new SafeFetchError("Unexpected port");
  if (u.hostname.includes("\\") || u.hostname.startsWith("[")) throw new SafeFetchError("Invalid host");
  if (!hostAllowed(u.hostname, suffixes)) throw new SafeFetchError("Host is not allowed");
  return u;
}

// GET against a specific, pre-validated IP. SNI and certificate verification
// keep using the hostname (servername + default cert check), so TLS identity
// is preserved even though DNS is bypassed.
function pinnedGet(url: URL, ip: string, family: number, headers: Record<string, string> | undefined, timeoutMs: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: url.hostname,
        family,
        lookup: (_host, opts, cb) => {
          void opts;
          cb(null, ip, family === 6 ? 6 : 4);
        },
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        timeout: timeoutMs,
      },
      resolve,
    );
    req.on("timeout", () => {
      req.destroy(new SafeFetchError("Request timed out"));
    });
    req.on("error", (err) => {
      reject(err instanceof SafeFetchError ? err : new SafeFetchError("Could not reach the URL"));
    });
    req.end();
  });
}

function readCapped(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        res.destroy();
        reject(new SafeFetchError("Response too large"));
        return;
      }
      chunks.push(c);
    });
    res.on("end", () => resolve(Buffer.concat(chunks)));
    res.on("error", () => reject(new SafeFetchError("Response stream failed")));
  });
}

function consume(res: IncomingMessage) {
  res.resume();
}

// Fetch with every SSRF control applied. Throws SafeFetchError on any policy
// violation; network failures surface as SafeFetchError too (callers treat
// them as "download failed" either way).
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 25 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let current = parseUrl(rawUrl, opts.hostSuffixes);
  for (let hop = 0; ; hop++) {
    const { address, family } = await resolvePublicHost(current.hostname);
    let res: IncomingMessage;
    try {
      res = await pinnedGet(current, address, family, opts.headers, timeoutMs);
    } catch (err) {
      if (err instanceof SafeFetchError) throw err;
      throw new SafeFetchError("Could not reach the URL");
    }
    const status = res.statusCode ?? 500;
    if (status >= 300 && status < 400) {
      const loc = res.headers.location;
      consume(res);
      if (!loc) throw new SafeFetchError("Redirect without a target");
      if (hop >= maxRedirects) throw new SafeFetchError("Too many redirects");
      let next: URL;
      try {
        next = new URL(loc, current);
      } catch {
        throw new SafeFetchError("Invalid redirect target");
      }
      current = parseUrl(next.toString(), opts.hostSuffixes);
      continue;
    }
    if (status < 200 || status >= 300) {
      consume(res);
      throw new SafeFetchError(`HTTP ${status}`);
    }
    try {
      const body = await readCapped(res, maxBytes);
      return { body, contentType: res.headers["content-type"] ?? null, finalUrl: current.toString() };
    } finally {
      res.destroy?.();
    }
  }
}
