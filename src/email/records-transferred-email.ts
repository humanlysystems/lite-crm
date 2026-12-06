import { type Holdings, holdingsTotal } from "../people/delete-person";

const NOUNS: [keyof Holdings, string, string][] = [
  ["deals", "open deal", "open deals"],
  ["leads", "lead", "leads"],
  ["contacts", "contact", "contacts"],
  ["companies", "company", "companies"],
  ["tasks", "open task", "open tasks"],
  ["intake", "lead source (form, API key or hook)", "lead sources (forms, API keys or hooks)"],
];

/** "4 open deals, 12 leads and 3 open tasks": what moved, for the email and the Delete sheet's wording. */
export function holdingsSentence(h: Holdings): string {
  const parts = NOUNS.filter(([key]) => h[key] > 0).map(([key, one, many]) => `${h[key]} ${h[key] === 1 ? one : many}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
}

/** Tells the recipient what they were given, so a batch of deals doesn't land on their board unannounced. */
export async function sendRecordsTransferredEmail(env: Env, to: string, from: { name: string; adminName: string; holdings: Holdings }): Promise<void> {
  if (holdingsTotal(from.holdings) === 0) return;
  // A name is free text: no line breaks in a header.
  const subject = `${from.name.replace(/[\r\n]+/g, " ")}'s records in ${env.APP_NAME} are now yours`;
  const text = [
    `${from.adminName} removed ${from.name} from ${env.APP_NAME} and gave their records to you: ${holdingsSentence(from.holdings)}.`,
    "",
    `They're on your lists and board now: ${env.APP_ORIGIN}`,
    "Their won and lost deals, notes and invoices stay under their name.",
  ].join("\n");
  await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: env.APP_NAME }, to, subject, text });
}
