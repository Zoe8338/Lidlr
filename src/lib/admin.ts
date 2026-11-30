// Admin access: determined live from the ADMIN_EMAILS allowlist on every
// request — there is no database flag and nothing stored client-side, so a
// session cookie alone never grants admin rights. The allowlist lives in the
// server's .env (docker compose passes it into the container only).
import { headers } from "next/headers";
import type { User } from "@prisma/client";
import { currentUser } from "./auth.ts";
import { hit } from "./ratelimit.ts";

export async function currentAdmin() {
  const user = await currentUser();
  return user && isAdminEmail(user.email) ? user : null;
}

// Guard for admin server actions: authorization + per-admin action rate limit.
// Fails closed.
export async function guardAdmin(): Promise<User> {
  const admin = await currentAdmin();
  if (!admin) throw new Error("Forbidden — admin sign-in required");
  const h = await headers();
  if (!hit(`admin:actions:${admin.email}`, 30, 60_000).ok) {
    throw new Error("Too many admin actions — slow down");
  }
  return admin;
}

export function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return adminEmails().includes(email.toLowerCase());
}
