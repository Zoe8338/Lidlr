// Offline security checks for the pure validators in src/lib (paths, crawl
// API validation, admin roles, rate limiter, SSRF guards, image signatures,
// CSP config, entrypoint policy). Run: ./scripts/security-check.sh
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const BASE = process.argv[2] || "/tmp/lidlr-sec";
import { createRequire } from "node:module";
const require2 = createRequire(import.meta.url);
const net = require2(process.argv[2] + "/net.js");
const rl = require2(process.argv[2] + "/ratelimit.js");
const paths = require2(process.argv[2] + "/paths.js");
const cv = require2(process.argv[2] + "/crawlValidation.js");
const admin = require2(process.argv[2] + "/admin.js");
const images = require2(process.argv[2] + "/images.js");
const { THEME_SCRIPT } = require2(process.argv[2] + "/themeScript.js");

const SUFFIXES = net.IMAGE_HOST_SUFFIXES;

// --- host allowlist -------------------------------------------------------
for (const h of ["www.lidl.de", "lidl.pt", "lidl.com.mt", "lidl.co.uk", "manuals.sit-connect.com"]) {
  assert.ok(net.hostAllowed(h, SUFFIXES), `should allow ${h}`);
}
for (const h of [
  "lidl.evil.com",       // look-alike that the old regex accepted
  "lidl.evil.example",
  "evillidl.de",
  "notlidl.de",
  "schwarz.evil.com",
  "lidl.de.evil.com",
  "evil.com",
  "localhost",
  "metadata.google.internal",
]) {
  assert.ok(!net.hostAllowed(h, SUFFIXES), `should reject ${h}`);
}

// --- private/internal IP ranges ------------------------------------------
for (const ip of [
  "127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1",
  "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fe80::1", "fd00::1",
  "::ffff:127.0.0.1", "ff02::1", "2001:db8::1", "198.18.0.1", "203.0.113.9",
  "192.0.2.7", "240.0.0.1", "224.0.0.5",
]) {
  assert.ok(net.isPrivateIp(ip), `should flag private ${ip}`);
}
for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "172.32.0.1", "172.15.255.255"]) {
  assert.ok(!net.isPrivateIp(ip), `should allow public ${ip}`);
}
assert.ok(net.isPrivateIp("not-an-ip"), "unparseable IP must be flagged");

// --- rate limiter ---------------------------------------------------------
const key = `test:${Math.random()}`;
for (let i = 0; i < 5; i++) assert.ok(rl.hit(key, 5, 60_000).ok, "calls 1-5 pass");
const blocked = rl.hit(key, 5, 60_000);
assert.ok(!blocked.ok, "6th call is limited");
assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60, "retry-after is sane");
assert.ok(rl.hit(`other:${Math.random()}`, 5, 60_000).ok, "independent buckets");

// bounded storage: unique keys cannot grow the map without limit
const before = 50_000;
for (let i = 0; i < before; i++) rl.hit(`flood:${i}`, 1, 1000);
// still responsive and bounded (implementation caps at MAX_BUCKETS = 10000)
const rlSrc = fs.readFileSync(new URL("../src/lib/ratelimit.ts", import.meta.url), "utf8");
assert.ok(/MAX_BUCKETS = 10_000/.test(rlSrc), "rate limiter must declare a hard bucket cap");

// --- client IP ------------------------------------------------------------
assert.strictEqual(rl.clientIpFromHeaders(new Headers({ "x-forwarded-for": "1.2.3.4" })), "direct",
  "must ignore XFF unless TRUST_PROXY=1");

// --- leaflet path traversal -------------------------------------------------
for (const id of [
  "../etc/passwd", "..\\windows", "..", "a/b", "a\\b", "/etc/passwd", "C:\\temp",
  "%2e%2e%2f", "%2E%2E/", "..%2f", "..%252f", "id\u0000.pdf", "id\n", "id ",
  ".pdf", "a".repeat(65), "id.pdf", "id;rm", "id$IFS", "é", "id#",
]) {
  assert.throws(() => paths.validateId(id), `validateId must reject ${JSON.stringify(id)}`);
}
for (const id of ["Ab1_-", "a".repeat(64), "1234567890"]) {
  assert.strictEqual(paths.validateId(id), id, `validateId must accept ${id}`);
}

// containment: resolved path must stay inside the root
assert.throws(() => paths.leafletPdfPath("PT", "../escape"), "traversal flyer id must throw");
assert.throws(() => paths.leafletPdfPath("../x", "abc"), "traversal cc must throw");
assert.throws(() => paths.leafletPdfPath("PT", "/etc/passwd"), "absolute flyer id must throw");
assert.throws(() => paths.manualPath("../../etc", "passwd.pdf"), "manual erp traversal must throw");
assert.throws(() => paths.manualPath("123", "../../secret.pdf"), "manual file traversal must throw");
const inside = paths.leafletPdfPath("PT", "flyer-1");
assert.ok(inside.endsWith(path_join("leaflets", "PT", "flyer-1.pdf")), "valid id resolves inside leaflets dir");

function path_join(...parts) {
  return parts.join("/");
}

// symlink escape: a symlink inside the tree pointing out must be caught
{
  const root = fs.mkdtempSync("/tmp/lidlr-pathtest-");
  const secret = fs.mkdtempSync("/tmp/lidlr-secret-");
  fs.writeFileSync(path.join(secret, "target.txt"), "secret");
  fs.symlinkSync(path.join(secret, "target.txt"), path.join(root, "link.txt"));
  assert.throws(() => paths.assertInside(root, path.join(root, "link.txt")), "existing symlink pointing outside must throw");
  assert.ok(paths.assertInside(root, path.join(root, "not-yet-created.txt")).startsWith(root));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(secret, { recursive: true, force: true });
}

// --- crawl API validation ---------------------------------------------------
const COUNTRIES = ["DE", "AT", "PT", "FR"];
const BRANDS = ["parkside", "esmara", "crivit"];

function expect400(raw) {
  const r = cv.parseCrawlBody(raw, COUNTRIES, BRANDS);
  assert.ok(!r.ok, `must reject ${raw.slice(0, 60)}`);
}
function expectOk(raw, check) {
  const r = cv.parseCrawlBody(raw, COUNTRIES, BRANDS);
  assert.ok(r.ok, `must accept ${raw.slice(0, 60)} (${r.ok ? "" : r.error})`);
  if (check) check(r.body);
}

expect400("not json");
expect400("{invalid");
expect400("");
expect400("[]");
expect400("null");
expect400("{}"); // no scope: must never imply all-country crawl
expect400('{"countries":[]}');
expect400('{"countries":["XX"]}'); // unknown country
expectOk('{"countries":["de"]}', (b) => assert.deepStrictEqual(b.countries, ["DE"])); // normalized
expect400('{"countries":"PT"}'); // not an array
expect400('{"countries":["PT"],"brands":["unknown-brand"]}'); // unknown brand
expect400('{"countries":["PT"],"maxItemsPerBrand":0}');
expect400('{"countries":["PT"],"maxItemsPerBrand":10001}');
expect400('{"countries":["PT"],"alerts":"yes"}'); // wrong type
expect400('{"countries":["PT"],"evil":"x"}'); // unexpected property
expect400('{"all":true,"countries":["PT"]}'); // ambiguous scope
expect400('{"brands":["parkside"]}'); // brands alone are not a scope

expectOk('{"countries":["PT"]}', (b) => {
  assert.deepStrictEqual(b.countries, ["PT"]);
  assert.strictEqual(b.all, false);
  assert.strictEqual(b.alerts, true); // default
  assert.strictEqual(b.leaflets, false);
  assert.strictEqual(b.manuals, false);
});
expectOk('{"all":true,"brands":["parkside"],"manuals":true}', (b) => {
  assert.strictEqual(b.all, true);
  assert.deepStrictEqual(b.brands, ["parkside"]);
  assert.strictEqual(b.manuals, true);
});
expectOk('{"countries":["pt","PT","de"],"maxItemsPerBrand":100}', (b) => {
  assert.deepStrictEqual(b.countries, ["PT", "DE"]); // normalized + deduped
  assert.strictEqual(b.maxItemsPerBrand, 100);
});

// leaflets endpoint validation
const lr = cv.parseLeafletsBody("garbage", COUNTRIES);
assert.ok(!lr.ok, "malformed leaflets body rejected");
assert.ok(!cv.parseLeafletsBody("{}", COUNTRIES).ok, "leaflets body requires explicit scope");
assert.ok(!cv.parseLeafletsBody('{"countries":["ZZ"]}', COUNTRIES).ok, "unknown leaflets country rejected");
assert.ok(cv.parseLeafletsBody('{"countries":["PT"],"downloadPdf":false}', COUNTRIES).ok, "valid leaflets body accepted");

// --- admin roles: fail closed ------------------------------------------------
const adminSrc = fs.readFileSync(new URL("../src/lib/admin.ts", import.meta.url), "utf8");
const env = process.env;

env.ADMIN_ROLES = "ops@example.com=operations,super@example.com=super,bad@example.com=notarole";
assert.strictEqual(admin.adminRole("ops@example.com"), "operations");
assert.strictEqual(admin.adminRole("super@example.com"), "super");
assert.strictEqual(admin.adminRole("unmapped@example.com"), null, "unmapped admin must get no role");
assert.strictEqual(admin.adminRole("bad@example.com"), null, "invalid role name must get no role");
assert.strictEqual(admin.adminRole("unmapped@example.com=super"), null);
assert.strictEqual(admin.canAccess("unmapped@example.com", "view"), false, "unmapped admin denied");
assert.strictEqual(admin.canAccess("bad@example.com", "*"), false, "invalid role cannot gain caps");
assert.strictEqual(admin.canAccess("super@example.com", "anything"), true, "explicit super has all caps");
assert.strictEqual(admin.canAccess("ops@example.com", "products"), false, "operations lacks products cap");
assert.strictEqual(admin.canAccess("ops@example.com", "jobs"), true, "operations has jobs cap");

env.ADMIN_ROLES = "";
assert.strictEqual(admin.adminRole("someone@example.com"), null, "empty ADMIN_ROLES grants nothing");
env.ADMIN_ROLES = ",, =";
assert.strictEqual(admin.adminRole("someone@example.com"), null, "garbage ADMIN_ROLES grants nothing");

delete env.ADMIN_ROLES;
assert.strictEqual(admin.adminRole("legacy@example.com"), "super", "unset ADMIN_ROLES keeps legacy single-admin behaviour");

// roleCan never grants for null
assert.strictEqual(admin.roleCan(null, "view"), false);
assert.strictEqual(admin.roleCan(null, "*"), false);
env.ADMIN_ROLES = env.LIDLR_TEST_ADMIN_ROLES ?? "";

// --- image signature validation ---------------------------------------------
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(8)]);
const html = Buffer.from("<html><script>alert(1)</script></html>");
const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]);
assert.strictEqual(images.detectImageType(jpeg), "image/jpeg");
assert.strictEqual(images.detectImageType(png), "image/png");
assert.strictEqual(images.detectImageType(webp), "image/webp");
assert.strictEqual(images.detectImageType(gif), "image/gif");
assert.strictEqual(images.detectImageType(html), null, "HTML must not be served as an image");
assert.strictEqual(images.detectImageType(Buffer.alloc(0)), null);
assert.strictEqual(images.readStoredImage("../../etc/passwd"), null, "image name traversal must be rejected");
assert.strictEqual(images.readStoredImage("a".repeat(64) + ".html"), null, "non-image extension must be rejected");

// --- headers / CSP (import the real next.config) -----------------------------
assert.strictEqual(typeof THEME_SCRIPT, "string");
const { default: nextConfig } = await import(new URL("../next.config.mjs", import.meta.url).href);
const headers = await nextConfig.headers();
const all = headers.flatMap((h) => h.headers);
function hval(name) {
  const found = all.filter((x) => x.key.toLowerCase() === name.toLowerCase());
  return found.map((x) => x.value).join(" | ");
}
assert.strictEqual(hval("X-Frame-Options"), "DENY");
assert.strictEqual(hval("X-Content-Type-Options"), "nosniff");
const csp = hval("Content-Security-Policy");
for (const directive of [
  "default-src 'self'", "script-src 'self' 'sha256-", "base-uri 'self'",
  "frame-ancestors 'none'", "form-action 'self'", "object-src 'self'",
  "img-src 'self' data:", "https://*.lidl.de",
]) {
  assert.ok(csp.includes(directive), `CSP must contain ${directive}`);
}
// the theme script hash must actually match the shipped script
const hashMatch = csp.match(/'sha256-([A-Za-z0-9+/=]+)'/);
assert.ok(hashMatch, "CSP must carry a sha256 hash");
const { createHash } = await import("node:crypto");
assert.strictEqual(
  `'sha256-${createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`,
  `'sha256-${hashMatch[1]}'`,
  "CSP theme-script hash must match src/lib/themeScript.ts",
);

// --- entrypoint: no automatic destructive schema changes ----------------------
const entry = fs.readFileSync(new URL("../docker-entrypoint.sh", import.meta.url), "utf8");
assert.ok(!/db push[^\n]*--accept-data-loss/.test(entry.replace(/\n[^\n]*only if you accept[\s\S]*$/, "")),
  "entrypoint must not auto-run --accept-data-loss");
assert.ok(/AUTH_SECRET/.test(entry), "entrypoint must fail fast without AUTH_SECRET");
assert.ok(/pre-schema\.bak/.test(entry), "entrypoint must back up the DB before schema sync");

console.log("security checks passed");
