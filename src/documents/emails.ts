import { sendMail } from "../email/send-mail";
import { hmacWithAuthSecret } from "../lib/crypto";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";

// Every email the documents flow sends. Plain text, one link at most. Signer links are derived from the
// recipient id with AUTH_SECRET, so a reminder can repeat the same link; only the link's hash is stored.

/** The signer's link token: HMAC of the route row id. 256 bits, never stored, recomputable for reminders. */
export const signerToken = (env: Env, recipientId: string) => hmacWithAuthSecret(env.AUTH_SECRET, `document-signer:${recipientId}`);

export const signerLink = async (env: Env, recipientId: string) => `${env.APP_ORIGIN}/s/${await signerToken(env, recipientId)}`;

async function fromName(env: Env): Promise<string> {
  return (await getSetting(env.DB, COMPANY_NAME_KEY)) || env.APP_NAME;
}

async function send(env: Env, to: string, subject: string, lines: string[], attachment?: { filename: string; content: ArrayBuffer }): Promise<void> {
  await sendMail(env, {
    from: { email: env.MAIL_FROM, name: await fromName(env) },
    to,
    subject,
    text: lines.join("\n"),
    ...(attachment ? { attachments: [{ disposition: "attachment" as const, filename: attachment.filename, type: "application/pdf", content: attachment.content }] } : {}),
  });
}

export async function emailSignRequest(env: Env, to: { email: string; name: string; recipientId: string }, title: string, reminder: boolean): Promise<void> {
  const company = await fromName(env);
  await send(env, to.email, `${reminder ? "Reminder: " : ""}Please sign: ${title}`, [
    `Hello${to.name ? ` ${to.name}` : ""},`,
    "",
    `${company} sent you "${title}" to sign.`,
    "",
    "Open your link, ask for a code (we email it to this address), read the document and sign:",
    await signerLink(env, to.recipientId),
    "",
    "The link is yours alone. If you weren't expecting this, ignore it.",
  ]);
}

export async function emailSignerCode(env: Env, to: string, code: string, title: string): Promise<void> {
  await send(env, to, `Your code to sign ${title}`, [`Your code is ${code}`, "", "It works for 10 minutes. If you didn't ask for it, ignore this email."]);
}

/** To our own people: an approval is waiting in the app. */
export async function emailApprovalRequest(env: Env, to: string, title: string, documentId: string, reminder: boolean): Promise<void> {
  await send(env, to, `${reminder ? "Reminder: " : ""}Approve: ${title}`, [`"${title}" is waiting for your approval.`, "", `${env.APP_ORIGIN}/documents/${documentId}`]);
}

/** To the sender: returned, declined or completed. */
export async function emailSender(env: Env, to: string, title: string, documentId: string, what: "returned" | "declined" | "completed", note: string, who: string): Promise<void> {
  const subject = { returned: `Returned: ${title}`, declined: `Declined: ${title}`, completed: `Signed by everyone: ${title}` }[what];
  const lines = {
    returned: [`${who} returned "${title}". It's a draft again: change it and send it once more.`],
    declined: [`${who} declined to sign "${title}".`],
    completed: [`Everyone has signed "${title}". The signed PDF is on the record.`],
  }[what];
  await send(env, to, subject, [...lines, ...(note ? ["", `Their note: ${note}`] : []), "", `${env.APP_ORIGIN}/documents/${documentId}`]);
}

/** The final PDF, to every signer and Copy recipient. */
export async function emailFinal(env: Env, to: string, title: string, pdf: ArrayBuffer): Promise<void> {
  const filename = `${title.replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/\s+/g, "-") || "document"}-signed.pdf`;
  await send(env, to, `Signed: ${title}`, [`"${title}" has been signed by everyone. The signed PDF, with its certificate of completion, is attached.`], { filename, content: pdf });
}
