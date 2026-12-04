/**
 * Why a webhook URL can't be used, or null if it can (design §5: HTTPS only, never the CRM itself).
 * Also refuses hosts that only make sense inside a private network, and IP literals: a webhook that points
 * at an address instead of a name is almost always a probe, not an integration.
 */
export function webhookUrlProblem(raw: string, appOrigin: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Enter a full address, like https://hooks.example.com/crm.";
  }
  if (url.protocol !== "https:") return "Webhooks are sent over HTTPS only.";
  if (url.username || url.password) return "Put credentials in the receiver's check of the signature, not in the address.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === new URL(appOrigin).hostname.toLowerCase()) return "A webhook can't point at this CRM.";
  // IPv4 literal, or IPv6 literal (URL keeps the brackets in hostname).
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return "Use a host name, not an IP address.";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".")) {
    return "Use a public address.";
  }
  return null;
}
