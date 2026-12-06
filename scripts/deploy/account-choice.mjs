/**
 * Decides which Cloudflare account a deploy goes into. Returns { id } or { ask: true } (the caller shows a menu).
 * With several accounts and nobody at a terminal (--yes in CI, output piped), it stops instead of taking the
 * first account: that one is whichever Cloudflare lists first, which can be someone else's shared account.
 */
export function accountChoice(accounts, envAccountId, canAsk) {
  if (envAccountId) {
    if (accounts.length > 0 && !accounts.some((a) => a.id === envAccountId))
      throw new Error(`CLOUDFLARE_ACCOUNT_ID is not one of this login's accounts: ${accountList(accounts)}.`);
    return { id: envAccountId };
  }
  if (accounts.length === 0) throw new Error("This Cloudflare login has no accounts.");
  if (accounts.length === 1) return { id: accounts[0].id };
  if (canAsk) return { ask: true };
  throw new Error(`This Cloudflare login can reach ${accounts.length} accounts: ${accountList(accounts)}. Set CLOUDFLARE_ACCOUNT_ID to the one to deploy into.`);
}

const accountList = (accounts) => accounts.map((a) => `${a.name} (${a.id})`).join(", ");
