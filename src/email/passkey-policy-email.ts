/**
 * Sent instead of a sign-in link when the passkey requirement covers the person and they have a passkey. Sent
 * whether or not the request was theirs, exactly like a link would be, so the response to "email me a link"
 * stays the same for every address and reveals nothing about the account.
 */
export async function sendUsePasskeyEmail(env: Env, to: string): Promise<void> {
  const subject = `Sign in to ${env.APP_NAME} with your passkey`;
  const text = [
    `Someone asked for a sign-in link for this address. ${env.APP_NAME} requires a passkey for your account, so sign-in links are turned off for it.`,
    "",
    `Sign in at ${env.APP_ORIGIN}/sign-in and choose your passkey.`,
    "If you've lost the device your passkey is on, ask an Admin to reset your passkeys. You can then sign in with a link and add a new one.",
    "If you didn't ask for this, ignore this email.",
  ].join("\n");
  await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: env.APP_NAME }, to, subject, text });
}

/** Security notice to the person whose passkeys an Admin removed, so a reset they didn't ask for doesn't go unseen. */
export async function sendPasskeysResetEmail(env: Env, to: string, adminName: string): Promise<void> {
  const subject = `Your ${env.APP_NAME} passkeys were reset`;
  const text = [
    `${adminName} removed all passkeys from your ${env.APP_NAME} account and signed it out everywhere.`,
    "",
    `Sign in at ${env.APP_ORIGIN}/sign-in with an emailed link, then add a new passkey.`,
    "If you didn't ask for this, tell your admin.",
  ].join("\n");
  await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: env.APP_NAME }, to, subject, text });
}
