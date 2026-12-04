/** Emails are stored trimmed and lowercased, so uniqueness and dedupe compare like with like. Empty → null. */
export function normaliseEmail(raw: string | null | undefined): string | null {
  const email = (raw ?? "").trim().toLowerCase();
  return email === "" ? null : email;
}

/**
 * Reduces whatever people paste ("https://www.Acme.example/about", "acme.example:443") to the bare host.
 * Returns null for empty input and throws for something that isn't a host, so the route can answer 400.
 */
export function normaliseDomain(raw: string | null | undefined): string | null {
  let host = (raw ?? "").trim().toLowerCase();
  if (host === "") return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  host = host.split(/[/?#]/, 1)[0]!; // path, query, fragment
  host = host.replace(/:\d+$/, ""); // port
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw new InvalidDomainError();
  }
  return host;
}

export class InvalidDomainError extends Error {}

export function emailDomain(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  return at === -1 ? null : email.slice(at + 1);
}

// Personal mailbox providers: a lead from one of these says nothing about which company they work for,
// so they never produce a suggested company (design §3 dedupe rule 3).
const FREE_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.de",
  "web.de",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "yandex.ru",
  "qq.com",
  "163.com",
]);

export function isFreeMailDomain(domain: string): boolean {
  return FREE_MAIL_DOMAINS.has(domain);
}
