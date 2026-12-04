// The one place app code hands a composed email to the EMAIL binding. Subjects and sender names are built
// from user-controlled text (lead names, document titles, company name); a CR or LF in a header value could
// start a new header (e.g. "Bcc:"). Folding line breaks here covers every caller at once.

/** CR, LF and the Unicode line/paragraph separators, in any run, become one space. */
export function singleLineHeader(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function singleLineSender(from: string | EmailAddress): string | EmailAddress {
  return typeof from === "string" ? from : { ...from, name: singleLineHeader(from.name) };
}

export async function sendMail(env: Pick<Env, "EMAIL">, message: EmailMessageBuilder): Promise<void> {
  await env.EMAIL.send({ ...message, subject: singleLineHeader(message.subject), from: singleLineSender(message.from) });
}
