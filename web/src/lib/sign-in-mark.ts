/** What Settings › People knows about how one person signs in. */
export interface SignInFacts {
  active: number;
  hasSignedIn: boolean;
  passkeys: number;
}

/**
 * The icon after a person's name on Settings › People: a key with how many passkeys they have, or an envelope when they
 * sign in by emailed link. None for someone who has never signed in or is deactivated, since the row's pill already says
 * so (people-passkeys mock).
 */
export function signInMark(p: SignInFacts): { icon: "key" | "mail"; tip: string } | null {
  if (!p.active || !p.hasSignedIn) return null;
  if (p.passkeys === 0) return { icon: "mail", tip: "Magic link" };
  return { icon: "key", tip: p.passkeys === 1 ? "1 passkey enabled" : `${p.passkeys} passkeys enabled` };
}
