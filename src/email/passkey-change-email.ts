import { getTimeZone } from "../settings-repo";

export type PasskeyChange = "added" | "removed";

interface PasskeyChangeEmail {
  to: string;
  change: PasskeyChange;
  passkeyName: string;
  at: Date;
}

// A removed passkey can't be removed again, so that notice points at ending the intruder's sessions instead.
const IF_NOT_YOU: Record<PasskeyChange, string> = {
  added: "If this wasn't you, remove it in Settings → Your profile → Passkeys and tell your admin.",
  removed: "If this wasn't you, choose Sign out everywhere in Settings → Your profile → Sessions and tell your admin.",
};

/**
 * Security notice, sent to the account's own address whatever its notification setting: a passkey added by
 * someone holding a stolen session would otherwise be silent and survive "Sign out everywhere".
 */
export async function sendPasskeyChangeEmail(env: Env, mail: PasskeyChangeEmail): Promise<void> {
  const timeZone = await getTimeZone(env.DB);
  const when = mail.at.toLocaleString("en-GB", { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const subject = `A passkey was ${mail.change} on your ${env.APP_NAME} account`;
  const text = [
    `The passkey "${mail.passkeyName}" was ${mail.change} on your ${env.APP_NAME} account on ${when} (${timeZone}).`,
    "",
    IF_NOT_YOU[mail.change],
  ].join("\n");
  await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: mail.to, subject, text });
}
