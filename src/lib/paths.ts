import fs from "node:fs";
import path from "node:path";

// Centralized, containment-checked filesystem path construction for everything
// stored under DATA_DIR (leaflets, images, manuals). All IDs that become path
// segments must pass validateId() — a strict allowlist, never a sanitizer.
// Every helper resolves the final path and verifies it stays inside its root
// (including via symlinks, using realpath on the existing portion).

export const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

export function validateId(raw: string, label = "id"): string {
  if (!SAFE_ID_RE.test(raw)) throw new Error(`Invalid ${label}`);
  return raw;
}

export function validateCountryCode(raw: string): string {
  if (!COUNTRY_CODE_RE.test(raw)) throw new Error("Invalid country code");
  return raw;
}

export function dataRoot(): string {
  return path.resolve(process.env.DATA_DIR || "data");
}

// Resolves candidate inside root and throws if it escapes the root. When the
// candidate already exists on disk its realpath is checked too, so a symlink
// planted inside the tree cannot redirect reads/writes outside it.
export function assertInside(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes the storage directory");
  }
  try {
    const real = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(resolvedRoot);
    const relReal = path.relative(realRoot, real);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error("Path escapes the storage directory");
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Path escapes")) throw err;
    // not found yet — containment of the lexical path is what matters pre-create
  }
  return resolved;
}

function safeJoin(root: string, ...segments: string[]): string {
  return assertInside(root, path.join(root, ...segments));
}

// data/leaflets/<CC>/<flyerId>.pdf — both segments validated.
export function leafletDir(cc: string): string {
  return safeJoin(dataRoot(), "leaflets", validateCountryCode(cc));
}

export function leafletPdfPath(cc: string, flyerId: string): string {
  return safeJoin(leafletDir(cc), `${validateId(flyerId, "flyer id")}.pdf`);
}

// data/images/<name> — caller checks the name pattern; containment is enforced here.
export function imagesDir(): string {
  return safeJoin(dataRoot(), "images");
}

export function imagePath(name: string): string {
  if (!/^[a-f0-9]{64}\.(jpg|jpeg|png|webp|gif|avif)$/i.test(name)) {
    throw new Error("Invalid image file name");
  }
  return safeJoin(imagesDir(), name);
}

// data/manuals/<erp>/<sha>.pdf — erp may contain characters we do not fully
// trust (came from a crawl), so reject anything that could traverse.
export function manualsDir(): string {
  return safeJoin(dataRoot(), "manuals");
}

export function manualPath(erp: string, fileName: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(erp)) throw new Error("Invalid product number");
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(fileName) || fileName.includes("..")) throw new Error("Invalid manual file name");
  return safeJoin(manualsDir(), erp, fileName);
}
