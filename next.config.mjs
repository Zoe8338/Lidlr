import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** @type {import('next').NextConfig} */

// The one legitimate inline script is the theme bootstrap; its exact SHA-256
// hash is allowed in the CSP so no blanket 'unsafe-inline' is needed.
function themeScriptHash() {
  const src = fs.readFileSync(path.join(process.cwd(), "src/lib/themeScript.ts"), "utf8");
  const m = src.match(/THEME_SCRIPT = `([^`]*)`/);
  if (!m) throw new Error("themeScript.ts: THEME_SCRIPT literal not found");
  return `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`;
}

// Every lidl storefront tld the app legitimately loads cover images from
// (raw <img> tags on the archive page). Kept in sync with
// IMAGE_HOST_SUFFIXES in src/lib/net.ts — a test in scripts/security-check.mjs
// verifies both lists match.
const LIDL_TLDS = [
  "de", "at", "fr", "it", "es", "pt", "nl", "be", "pl", "cz", "sk", "hu", "ro",
  "bg", "gr", "ie", "hr", "si", "fi", "se", "dk", "lt", "lv", "ee", "cy", "lu",
  "ch",
];
const lidlHosts = [
  ...LIDL_TLDS.map((t) => `https://*.lidl.${t}`),
  ...LIDL_TLDS.map((t) => `https://lidl.${t}`),
  "https://*.lidl.com.mt",
  "https://lidl.com.mt",
  "https://*.sit-connect.com",
  "https://sit-connect.com",
];

const csp = [
  "default-src 'self'",
  `script-src 'self' ${themeScriptHash()}`,
  // Next.js injects style tags/attributes for styled-jsx & inline styles.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:" + (lidlHosts.length ? " " + lidlHosts.join(" ") : ""),
  "font-src 'self' data:",
  "connect-src 'self'",
  // The /view/pdf page embeds same-origin archived PDFs via <object>.
  "object-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "manifest-src 'self'",
].join("; ");

const nextConfig = {
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "www.lidl.*" },
      { protocol: "https", hostname: "www.lidl.com.mt" },
    ],
  },
  experimental: {
    // Admin leaflet PDF uploads go through server actions; the default 1 MB
    // limit would reject multi-MB leaflets. The upload path re-checks the
    // real size server-side (LEAFLET_MAX_PDF_MB) before reading the file.
    serverActions: { bodySizeLimit: "80mb" },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Content-Security-Policy", value: csp },
          // Only sent when the deployment terminates HTTPS everywhere.
          ...(process.env.ENABLE_HSTS === "1"
            ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
            : []),
        ],
      },
    ];
  },
};

export default nextConfig;
