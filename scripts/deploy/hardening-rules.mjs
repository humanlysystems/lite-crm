// Pure rules for the deploy's domain hardening step: what counts as already done, and what a change would set.
// Kept apart from the API calls so the tests can import it without a network, child processes or a terminal.

/** Cloudflare's min_tls_version values, oldest first. */
const TLS_VERSIONS = ["1.0", "1.1", "1.2", "1.3"];
export const MINIMUM_TLS_VERSION = "1.2";

/**
 * True when the zone accepts TLS older than 1.2. A zone already on 1.3 is left there: raising the floor is the
 * goal, never lowering it. An unknown value is treated as needing a change so the owner gets asked.
 */
export function tlsNeedsRaise(currentVersion) {
  const current = TLS_VERSIONS.indexOf(String(currentVersion));
  return current === -1 || current < TLS_VERSIONS.indexOf(MINIMUM_TLS_VERSION);
}

/** A TXT record value is a DMARC policy only when it starts with the v=DMARC1 tag (RFC 7489 §6.3). */
export function isDmarcRecord(txtContent) {
  // Cloudflare returns TXT content with its surrounding quotes; DMARC tags are case-insensitive.
  return /^"?\s*v\s*=\s*DMARC1\s*(;|"?$)/i.test(String(txtContent ?? ""));
}

export const DMARC_POLICIES = /** @type {const} */ (["quarantine", "none"]);

/**
 * The DMARC record the deploy offers to add when the mail domain has none. Relaxed alignment (the default) keeps
 * mail from subdomains passing; there is no rua= address, because reports would go to a mailbox nobody chose.
 */
export function dmarcRecordFor(policy) {
  if (!DMARC_POLICIES.includes(policy)) throw new Error(`Unknown DMARC policy "${policy}".`);
  return `v=DMARC1; p=${policy}`;
}

/** The zone (one of the account's domains) that a hostname belongs to: the longest zone name it ends with. */
export function zoneForHostname(hostname, zones) {
  const host = hostname.toLowerCase();
  return (
    zones
      .filter((zone) => host === zone || host.endsWith(`.${zone}`))
      .sort((a, b) => b.length - a.length)[0] ?? null
  );
}

/** "Public access is enabled at '<url>'." is what `wrangler r2 bucket dev-url get` prints when the r2.dev URL is on. */
export function r2DevUrlIsEnabled(wranglerOutput) {
  return /Public access is enabled at/i.test(wranglerOutput);
}
