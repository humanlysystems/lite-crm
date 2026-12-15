import { escapeHtml, operatorNames, renderTextPage } from "./pages";

/**
 * The install's security page. Unlike privacy and terms it is not editable in Settings: it describes what the
 * software does, which an Admin can't change, plus whom to tell (SECURITY_EMAIL, asked for by the deploy).
 * Every claim here must stay true of the code; the tests check the key terms.
 */
export function renderSecurityPage(companyName: string | null, securityEmail: string): string {
  const { who, whoAtSentenceStart } = operatorNames(companyName);
  const email = escapeHtml(securityEmail);
  const body = `<p>How this CRM is hosted and protected, and whom to tell if you find a problem.</p>
<h2>Reporting a problem</h2>
<p>Email <a href="mailto:${email}">${email}</a> with what you found and how to reproduce it. Please don't access other people's data or disrupt the service while testing. A flaw in the Lite CRM software itself can also be reported to its developer, Humanly Systems LLC, as described on <a href="https://litecrm.org/security" target="_blank" rel="noopener">litecrm.org/security</a>.</p>
<h2>Hosting</h2>
<p>The CRM runs in ${who}'s own Cloudflare account, on Cloudflare Workers, with no servers of its own. Records are in Cloudflare D1, files and PDFs in a private Cloudflare R2 bucket that is never public, background work on Cloudflare Queues, and email through Cloudflare Email Service. Traffic is HTTPS only, and Cloudflare's network filters attacks before they reach the app. D1 keeps point-in-time history, so the database can be restored to an earlier moment. The CRM also backs itself up every night to its private storage, and an Admin can restore a backup from Settings.</p>
<h2>Signing in</h2>
<p>There are no passwords. People sign in with a passkey or a single-use link emailed to them, valid for 15 minutes. Admins must use a passkey unless an Admin turns that off, and passkeys can be required for everyone; anyone required to use one can't sign in by link once they have one. Passkeys use post-quantum ML-DSA signatures (FIPS 204) when the device or password manager supports them; one that doesn't yet falls back to Ed25519, P-256 or RSA. Links are stored only as hashes. Only people an Admin invites can sign in. While a link is unused, asking again sends nothing new; once it is used or 15 minutes pass, another can be sent. The sign-in page is guarded by Cloudflare Turnstile, which stays invisible unless it wants a visitor to confirm, and sign-in attempts are rate limited.</p>
<p>Adding a passkey, an API key or an inbound hook, adding or changing a webhook, inviting people, changing their role, resetting their passkeys and changing who must use a passkey need a sign-in from the last 15 minutes, and the owner of an account is emailed whenever a passkey is added to it or removed in the app.</p>
<p>The session cookie is HttpOnly, Secure and SameSite, ends after 15 minutes without use and after 24 hours in any case, and is revoked when someone signs out or is removed.</p>
<h2>Inside the app</h2>
<p>Each person has a role (Admin, Manager, Sales, Accounts or Viewer), and every request is checked against it on the server. Changes and sign-ins go into an audit log. The app sends a strict Content-Security-Policy, refuses to be framed, and loads no third-party scripts or fonts apart from Cloudflare Turnstile on the sign-in page.</p>
<h2>Integrations</h2>
<p>API keys are shown once and stored only as hashes. Outgoing webhooks are signed with HMAC-SHA256 over a timestamp and the body, and their secrets are kept encrypted with AES-GCM. Inbound webhooks, website forms and email are rate limited, size limited and checked before anything is written. Email counts as coming from one of your people only when it passes DMARC for their address.</p>
<h2>Documents and signatures</h2>
<p>Signers open a private link and confirm a code emailed to them. Codes are stored as hashes and expire after 10 minutes. Each code allows five tries, and after fifteen wrong codes in total the link locks until the sender sends the document again. Each signed PDF carries an audit certificate, and its SHA-256 can be checked by anyone at <a href="/verify">/verify</a>.</p>
<h2>The software</h2>
<p>This CRM runs Lite CRM, which is open source, so its code can be read and checked by anyone. ${whoAtSentenceStart} keeps it up to date.</p>`;
  return renderTextPage("Security", `${whoAtSentenceStart} runs this CRM.`, body);
}

const SECURITY_TXT_LIFETIME_DAYS = 360;

/**
 * RFC 9116 security.txt. Expires is required and must be under a year out; it is computed per request, so the
 * file never goes stale while the install is running.
 */
export function securityTxt(appOrigin: string, securityEmail: string, now = new Date()): string {
  const expires = new Date(now.getTime() + SECURITY_TXT_LIFETIME_DAYS * 86_400_000);
  expires.setUTCHours(0, 0, 0, 0);
  return [
    `Contact: mailto:${securityEmail}`,
    `Expires: ${expires.toISOString()}`,
    "Preferred-Languages: en",
    `Policy: ${appOrigin}/security`,
    `Canonical: ${appOrigin}/.well-known/security.txt`,
    "",
  ].join("\n");
}
