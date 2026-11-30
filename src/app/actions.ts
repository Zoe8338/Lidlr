"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { prisma } from "@/lib/db";
import { currentUser, encryptSecret, endSession, issueLoginCode, revokeAllSessions, startSession, verifyLoginCode } from "@/lib/auth";
import { sendLoginCode } from "@/lib/mail";
import { clientIpFromHeaders, hit } from "@/lib/ratelimit";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_RE = /^\d{8}$/;
const PHONE_RE = /^\+[1-9]\d{6,14}$/;

function safeNext(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return raw.startsWith("/") && !raw.startsWith("//") ? raw : null;
}

// Normalized server-side email validation: trim, lowercase, bounded length,
// no control characters or newlines (header injection).
function cleanEmail(raw: FormDataEntryValue | null): string | null {
  const email = String(raw ?? "").trim().toLowerCase().slice(0, 254);
  if (!EMAIL_RE.test(email)) return null;
  if (/[\x00-\x1f\x7f]/.test(email)) return null;
  return email;
}

export async function requestLogin(formData: FormData) {
  const email = cleanEmail(formData.get("email"));
  if (!email) throw new Error("Valid email required");
  const h = await headers();
  const ip = clientIpFromHeaders(h);
  if (!hit(`login:req:email:${email}`, 3, 15 * 60_000).ok) throw new Error("Too many code requests — try again later");
  if (!hit(`login:req:ip:${ip}`, 10, 15 * 60_000).ok) throw new Error("Too many code requests — try again later");
  const code = await issueLoginCode(email);
  const sent = await sendLoginCode(email, code);
  if (!sent) {
    // Dev fallback only: never expose login codes in production (they only
    // live in this transient cookie when no email provider is configured).
    if (process.env.NODE_ENV !== "production") {
      const jar = await cookies();
      jar.set("lidlr_devcode", code, { httpOnly: true, sameSite: "lax", maxAge: 600, path: "/" });
    }
  }
  const next = safeNext(String(formData.get("next") || ""));
  redirect(
    `/login/verify?email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ""}`,
  );
}

export async function confirmLogin(formData: FormData) {
  const email = cleanEmail(formData.get("email"));
  const code = String(formData.get("code") || "").trim();
  const next = safeNext(String(formData.get("next") || ""));
  if (!email || !CODE_RE.test(code)) throw new Error("Enter the 8-digit code from the email");
  const h = await headers();
  const ip = clientIpFromHeaders(h);
  if (!hit(`login:verify:ip:${ip}`, 20, 15 * 60_000).ok) throw new Error("Too many attempts — try again later");
  if (!hit(`login:verify:email:${email}`, 5, 15 * 60_000).ok) throw new Error("Too many attempts — try again later");
  const userId = await verifyLoginCode(email, code);
  if (!userId) throw new Error("Invalid or expired code — request a new one");
  const jar = await cookies();
  jar.delete("lidlr_devcode");
  await startSession(userId);
  redirect(next ?? "/alerts");
}

function triState(raw: string): boolean | null {
  if (raw === "yes") return true;
  if (raw === "no") return false;
  return null;
}

export async function saveTracking(formData: FormData) {
  const user = await currentUser();
  if (!user) throw new Error("Sign in required");
  if (!hit(`track:save:${user.id}`, 20, 60_000).ok) throw new Error("Too many changes — try again in a minute");
  const erp = String(formData.get("erp") || "");
  const product = await prisma.product.findUnique({ where: { erpNumber: erp }, select: { erpNumber: true } });
  if (!product) throw new Error("Unknown product");
  const ccRaw = String(formData.get("countryCode") || "").trim().toUpperCase();
  const countryCode = /^[A-Z]{2}$/.test(ccRaw) ? ccRaw : null;
  const rawPrice = String(formData.get("maxPrice") || "").trim();
  const maxPrice = rawPrice === "" ? null : Number(rawPrice.replace(",", "."));
  if (maxPrice != null && (!Number.isFinite(maxPrice) || maxPrice < 0)) throw new Error("Invalid price");
  const offerOnly = triState(String(formData.get("offer") || "any"));
  const onlineOnly = triState(String(formData.get("online") || "any"));
  const notifyEmail = formData.get("notifyEmail") === "on" || formData.get("notifyEmail") === "1";
  const notifyWhatsapp = formData.get("notifyWhatsapp") === "on" || formData.get("notifyWhatsapp") === "1";
  await prisma.tracking.upsert({
    where: { userId_erpNumber: { userId: user.id, erpNumber: erp } },
    update: { countryCode, maxPrice, offerOnly, onlineOnly, notifyEmail, notifyWhatsapp },
    create: {
      userId: user.id,
      erpNumber: erp,
      countryCode,
      maxPrice,
      offerOnly,
      onlineOnly,
      notifyEmail,
      notifyWhatsapp,
    },
  });
  revalidatePath("/alerts");
  revalidatePath(`/products/${erp}`);
  return { ok: true };
}

export async function logout() {
  await endSession();
  revalidatePath("/");
  redirect("/");
}

export async function toggleTrack(formData: FormData) {
  const user = await currentUser();
  if (!user) throw new Error("Sign in to track products");
  if (!hit(`track:toggle:${user.id}`, 20, 60_000).ok) throw new Error("Too many changes — try again in a minute");
  const erp = String(formData.get("erp") || "");
  const product = await prisma.product.findUnique({ where: { erpNumber: erp } });
  if (!product) throw new Error("Unknown product");
  const existing = await prisma.tracking.findUnique({
    where: { userId_erpNumber: { userId: user.id, erpNumber: erp } },
  });
  if (existing) {
    await prisma.tracking.delete({ where: { id: existing.id } });
  } else {
    await prisma.tracking.create({ data: { userId: user.id, erpNumber: erp } });
  }
  revalidatePath("/alerts");
  revalidatePath(`/products/${erp}`);
}

export async function saveTarget(formData: FormData) {
  const user = await currentUser();
  if (!user) throw new Error("Sign in required");
  const erp = String(formData.get("erp") || "");
  const raw = String(formData.get("maxPrice") || "").trim();
  const maxPrice = raw === "" ? null : Number(raw.replace(",", "."));
  if (maxPrice != null && (!Number.isFinite(maxPrice) || maxPrice < 0)) throw new Error("Invalid price");
  const result = await prisma.tracking.updateMany({
    where: { userId: user.id, erpNumber: erp },
    data: { maxPrice },
  });
  if (result.count === 0) throw new Error("Not tracking this product");
  revalidatePath("/alerts");
  revalidatePath(`/products/${erp}`);
}

export async function saveNotifSettings(formData: FormData) {
  const user = await currentUser();
  if (!user) throw new Error("Sign in required");
  const notifyEmail = formData.get("notifyEmail") === "on";
  const rawPhone = String(formData.get("whatsappPhone") || "").trim().replace(/[\s()-]/g, "");
  if (rawPhone && !PHONE_RE.test(rawPhone)) throw new Error("WhatsApp number must be in international format, e.g. +351912345678");
  const rawKey = String(formData.get("whatsappKey") || "").trim().slice(0, 200);
  if (/[\x00-\x1f\x7f]/.test(rawKey)) throw new Error("Invalid WhatsApp key");
  const notifyWhatsapp = !!rawPhone && (!!rawKey || !!user.whatsappKey);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      notifyEmail,
      notifyWhatsapp,
      whatsappPhone: rawPhone || null,
      whatsappKey: rawKey
        ? encryptSecret(rawKey)
        : user.whatsappKey && user.whatsappKey.startsWith("v1:")
          ? user.whatsappKey
          : user.whatsappKey
            ? encryptSecret(user.whatsappKey)
            : null,
    },
  });
  revalidatePath("/alerts");
}

export async function deleteAccount() {
  const user = await currentUser();
  if (!user) throw new Error("Sign in required");
  await revokeAllSessions(user.id);
  await prisma.user.delete({ where: { id: user.id } });
  await endSession();
  redirect("/");
}

export async function fetchLeafletsAction() {
  const { guardAdmin } = await import("@/lib/admin");
  await guardAdmin();
  const { fetchLeaflets } = await import("@/lib/leaflets");
  await fetchLeaflets();
  revalidatePath("/archive");
}

export async function dismissCookies(formData: FormData) {
  const choice = String(formData.get("choice") || "all");
  const jar = await cookies();
  jar.set("lidlr_consent", choice === "essential" ? "essential" : "all", {
    sameSite: "lax",
    maxAge: 365 * 24 * 3600,
    path: "/",
  });
  revalidatePath("/");
}
