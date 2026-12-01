// Inline theme bootstrap, kept in one place so next.config.mjs can compute its
// SHA-256 hash and allow exactly this script in the Content-Security-Policy
// (script-src 'self' 'sha256-…') instead of permitting unsafe-inline.
export const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem("lidlr_theme");if(t!=="light"&&t!=="dark"){t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.dataset.theme=t;}catch(e){}})()`;
