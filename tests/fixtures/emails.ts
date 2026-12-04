// .eml fixtures for email-to-lead (design §6). Fictional .example people only. CRLF line endings, as on the wire.

const eml = (lines: string[]) => lines.join("\r\n");

/** A stranger writes to the leads address: plain text. */
export const plainFromStranger = eml([
  "From: Omar Haddad <omar@haddad-group.example>",
  "To: leads@acme.example",
  "Subject: Pricing for 40 seats",
  "Date: Thu, 3 Dec 2026 09:15:00 +0000",
  "Message-ID: <plain-1@haddad-group.example>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hello, could you send pricing for 40 seats?",
  "",
  "Omar",
]);

/** HTML only, no text part. */
export const htmlOnly = eml([
  "From: \"Lumen Health\" <tomas@lumen-health.example>",
  "To: leads@acme.example",
  "Subject: Demo request",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<html><body><p>We&#39;d like a <b>demo</b> next week.</p><script>alert(1)</script><p>Thanks &amp; regards</p></body></html>",
]);

/** One of our users forwards a client's email (Gmail style header block in the body). */
export const forwardedByUser = (userEmail: string) =>
  eml([
    `From: Sam Ortiz <${userEmail}>`,
    "To: leads@acme.example",
    "Subject: Fwd: Renewal question",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Logging this one.",
    "",
    "---------- Forwarded message ---------",
    "From: Jonas Weber <j.weber@kessler-ag.example>",
    "Date: Wed, 2 Dec 2026 at 16:02",
    "Subject: Renewal question",
    `To: Sam Ortiz <${userEmail}>`,
    "",
    "Can we move the renewal to January?",
  ]);

/** One of our users writes to a client and BCCs the leads address (BCC isn't in the headers). */
export const bccByUser = (userEmail: string, clientEmail: string) =>
  eml([
    `From: Sam Ortiz <${userEmail}>`,
    `To: Priya Natarajan <${clientEmail}>`,
    "Subject: Next steps",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Priya, attached is the PoC plan we discussed.",
  ]);
