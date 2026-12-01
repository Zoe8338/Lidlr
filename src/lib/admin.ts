// Admin roles & permissions. Roles come from the optional ADMIN_ROLES env
// ("email=operations,bob@example.com=catalogue").
//
// Fail-closed rules:
// - When ADMIN_ROLES is SET, every admin must have an explicit, valid mapping.
//   An unmapped email, an invalid role name or an empty value resolves to NO
//   role and every capability check denies access. Misconfiguration can never
//   silently escalate to Super Admin.
// - When ADMIN_ROLES is entirely UNSET (legacy single-admin deployments),
//   admins listed in ADMIN_EMAILS keep full access so existing setups don't
//   lock out their owner on update. Set ADMIN_ROLES to opt into least privilege.
//
// Permissions are enforced in every server action and route handler via
// guardAdmin(capability) — hiding UI is never the check.
import { headers } from "next/headers";
import type { User } from "@prisma/client";
import { currentUser } from "./auth.ts";
import { hit } from "./ratelimit.ts";

export type AdminRole = "super" | "operations" | "catalogue" | "support";

const VALID_ROLES = new Set<string>(["super", "operations", "catalogue", "support"]);

export async function currentAdmin() {
  const user = await currentUser();
  return user && isAdminEmail(user.email) ? user : null;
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

// Resolves the admin's role, or null when it cannot be determined. Null never
// grants capabilities (roleCan(null, …) is always false) — an unknown or
// unmapped administrator is rejected, never promoted to Super Admin.
export function adminRole(email: string | null | undefined): AdminRole | null {
  const e = (email ?? "").toLowerCase();
  const raw = process.env.ADMIN_ROLES;
  if (raw === undefined) return "super"; // legacy: no role config at all
  for (const pair of raw.split(",")) {
    if (!pair.trim()) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const addr = pair.slice(0, eq).trim().toLowerCase();
    const role = pair.slice(eq + 1).trim().toLowerCase();
    if (addr && addr === e) {
      return VALID_ROLES.has(role) ? (role as AdminRole) : null;
    }
  }
  return null;
}

const ROLE_CAPS: Record<AdminRole, string[]> = {
  super: ["*"],
  operations: ["view", "jobs", "leaflets", "media", "notifications", "countries", "system", "audit"],
  catalogue: ["view", "products", "quality", "prices", "leaflets", "media", "audit"],
  support: ["view", "users", "notifications", "audit"],
};

export function roleCan(role: AdminRole | null, cap: string): boolean {
  if (!role) return false;
  const caps = ROLE_CAPS[role];
  return caps.includes("*") || caps.includes(cap);
}

export function canAccess(email: string | null | undefined, cap: string): boolean {
  return roleCan(adminRole(email), cap);
}

// Guard for admin server actions: authorization + capability check + per-admin
// action rate limit. Fails closed; an unknown/unsupported capability is denied.
export async function guardAdmin(cap = "view"): Promise<User> {
  const admin = await currentAdmin();
  if (!admin) throw new Error("Forbidden — admin sign-in required");
  const role = adminRole(admin.email);
  if (!cap || !/^[a-z]+$/.test(cap) || !roleCan(role, cap)) {
    throw new Error("Forbidden — your admin role does not allow this action");
  }
  const h = await headers();
  if (!hit(`admin:actions:${admin.email}`, 30, 60_000).ok) {
    throw new Error("Too many admin actions — slow down");
  }
  return admin;
}
