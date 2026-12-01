import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { prisma } from "./db.ts";

const COOKIE = "lidlr_session";
// Idle + absolute expiry (guide baseline: 24h idle / 7d absolute), tunable.
const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_HOURS || 24) * 3600 * 1000;
const SESSION_ABS_MS = Number(process.env.SESSION_ABS_DAYS || 7) * 24 * 3600 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const CODE_LENGTH = 8;

let cachedSecret: Buffer | null = null;
let productionSecretChecked = false;

// Resolves the server secret. In production an externally managed secret is
// REQUIRED: AUTH_SECRET (env) or AUTH_SECRET_FILE (Docker secrets file path).
// The old behaviour of auto-generating a secret and storing it next to the
// SQLite database would co-locate the AES key with the ciphertext it protects,
// so it now only exists in non-production (dev) environments.
export function resolveAuthSecret(
  env: { AUTH_SECRET?: string; AUTH_SECRET_FILE?: string; NODE_ENV?: string; DATA_DIR?: string },
  readFile: (p: string) => string,
  writeFile: (p: string, data: string) => void,
  mkDir: (p: string, opts?: { recursive?: boolean }) => void,
  exists: (p: string) => boolean,
  randomHex: () => string,
): Buffer {
  const production = env.NODE_ENV === "production";
  const fromEnv = env.AUTH_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error("AUTH_SECRET must be at least 32 characters");
    return Buffer.from(fromEnv, "utf8");
  }
  const secretFile = env.AUTH_SECRET_FILE?.trim();
  if (secretFile) {
    const value = readFile(secretFile).trim();
    if (!value) throw new Error(`AUTH_SECRET_FILE (${secretFile}) is empty`);
    if (value.length < 32) throw new Error("The secret in AUTH_SECRET_FILE must be at least 32 characters");
    return Buffer.from(value, "utf8");
  }
  if (production) {
    throw new Error(
      "AUTH_SECRET is not configured. In production, set AUTH_SECRET (a random 32+ character string, e.g. `openssl rand -hex 32`) or AUTH_SECRET_FILE (path to a mounted Docker secret). Lidlr refuses to start without it.",
    );
  }
  const dataDir = path.resolve(env.DATA_DIR || "data");
  mkDir(dataDir, { recursive: true });
  const file = path.join(dataDir, "auth-secret");
  if (exists(file)) {
    return Buffer.from(readFile(file), "utf8");
  }
  const generated = randomHex();
  writeFile(file, generated);
  return Buffer.from(generated, "utf8");
}

function secret(): Buffer {
  if (cachedSecret) return cachedSecret;
  cachedSecret = resolveAuthSecret(
    process.env,
    (p) => fs.readFileSync(p, "utf8"),
    (p, data) => fs.writeFileSync(p, data, { mode: 0o600 }),
    (p, opts) => fs.mkdirSync(p, opts),
    (p) => fs.existsSync(p),
    () => randomBytes(32).toString("hex"),
  );
  productionSecretChecked = true;
  return cachedSecret;
}

// Called at startup (instrumentation) so a production deployment without a
// configured secret fails fast with a clear message instead of at first use.
export function assertAuthSecretConfigured(): void {
  if (productionSecretChecked) return;
  secret();
}

export function hashCode(code: string): string {
  return createHmac("sha256", secret()).update(code.toUpperCase().trim()).digest("hex");
}

export function generateCode(): string {
  return String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");
}

export async function issueLoginCode(email: string): Promise<string> {
  const user = await prisma.user.upsert({ where: { email }, update: {}, create: { email } });
  await prisma.loginToken.deleteMany({ where: { userId: user.id, usedAt: null } });
  // Retention policy (see /privacy): used and expired codes are purged after
  // 24 h — no login material is kept longer than that.
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  await prisma.loginToken.deleteMany({ where: { OR: [{ expiresAt: { lt: dayAgo } }, { usedAt: { lt: dayAgo } }] } });
  const code = generateCode();
  await prisma.loginToken.create({
    data: { userId: user.id, codeHash: hashCode(code), expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });
  return code;
}

// Verifies an OTP: enforces the per-challenge guess limit, records failed
// attempts, and consumes the challenge with a conditional update so concurrent
// requests cannot reuse the same code. Returns the user id, or null on any
// failure (callers show a generic message either way).
export async function verifyLoginCode(email: string, code: string): Promise<number | null> {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return null;
  const token = await prisma.loginToken.findFirst({
    where: { userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { id: "desc" },
  });
  if (!token || token.attempts >= MAX_CODE_ATTEMPTS) return null;
  const expected = Buffer.from(token.codeHash, "hex");
  const given = Buffer.from(hashCode(code), "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    await prisma.loginToken.updateMany({
      where: { id: token.id, usedAt: null },
      data: { attempts: { increment: 1 } },
    });
    return null;
  }
  const consumed = await prisma.loginToken.updateMany({
    where: { id: token.id, usedAt: null, attempts: { lt: MAX_CODE_ATTEMPTS } },
    data: { usedAt: new Date() },
  });
  if (consumed.count === 0) return null;
  return user.id;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Revocable opaque session: the cookie holds a random 256-bit token, the
// database stores only its SHA-256 hash. Identity is always derived from the
// validated session row, never from a browser-supplied userId.
export async function startSession(userId: number) {
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  await prisma.session.deleteMany({
    where: { OR: [{ expiresAt: { lt: new Date(now) } }, { revokedAt: { lt: new Date(now - SESSION_ABS_MS) } }] },
  });
  await prisma.session.create({
    data: { userId, tokenHash: tokenHash(token), expiresAt: new Date(now + SESSION_ABS_MS) },
  });
  const jar = await cookies();
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.FORCE_INSECURE_COOKIES !== "1",
    maxAge: Math.floor(SESSION_ABS_MS / 1000),
    path: "/",
  });
}

export async function endSession() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (token) {
    await prisma.session.updateMany({
      where: { tokenHash: tokenHash(token) },
      data: { revokedAt: new Date() },
    });
  }
  jar.delete(COOKIE);
  jar.delete("lidlr_consent");
  jar.delete("lidlr_theme");
}

export async function revokeAllSessions(userId: number) {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function currentUser() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const session = await prisma.session.findUnique({
    where: { tokenHash: tokenHash(token) },
    include: { user: true },
  });
  const now = Date.now();
  if (!session || session.revokedAt) return null;
  if (session.expiresAt.getTime() < now) return null;
  if (now - session.lastSeenAt.getTime() > SESSION_IDLE_MS) return null;
  if (now - session.lastSeenAt.getTime() > 60_000) {
    try {
      await prisma.session.update({
        where: { id: session.id },
        data: { lastSeenAt: new Date(now) },
      });
    } catch {}
  }
  return session.user;
}

// Authenticated encryption (AES-256-GCM) for credentials stored at rest
// (e.g. the WhatsApp provider key). The key is derived from the server secret,
// which lives outside the database; ciphertext format: v1:<iv>:<tag>:<data>.
const encKey = () => createHash("sha256").update(secret()).update("lidlr:enc:v1").digest();

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

// Legacy values (saved before encryption existed) are returned unchanged and
// re-encrypted the next time the user saves the settings form.
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith("v1:")) return stored;
  const [tag, iv, data] = stored.slice(3).split(":");
  if (!tag || !iv || !data) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", encKey(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

