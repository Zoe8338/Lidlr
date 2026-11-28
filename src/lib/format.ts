// All dates across the site render day/month/year (dd/mm/yyyy), independent of locale.
const dateFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
const timeFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

export function fmtDate(d: Date | string | number | null | undefined): string {
  if (!d) return "";
  const date = d instanceof Date ? d : new Date(d);
  return isNaN(date.getTime()) ? "" : dateFmt.format(date);
}

export function fmtDateTime(d: Date | string | number | null | undefined): string {
  if (!d) return "";
  const date = d instanceof Date ? d : new Date(d);
  return isNaN(date.getTime()) ? "" : timeFmt.format(date);
}

// Regional-indicator emoji flag from a 2-letter ISO country code ("PT" -> \ud83c\uddf5\ud83c\uddf1).
export function countryFlag(code: string | null | undefined): string {
  const cc = (code ?? "").toUpperCase().trim();
  if (!/^[A-Z]{2}$/.test(cc)) return "";
  return cc.replace(/./g, (ch) => String.fromCodePoint(127397 + ch.charCodeAt(0)));
}
