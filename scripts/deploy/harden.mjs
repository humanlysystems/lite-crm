// The deploy's last step: checks the Cloudflare settings around the CRM that code can't set from wrangler.jsonc,
// offers to fix what is missing, and prints a checklist of whatever is left for the dashboard.
//
// Every change is asked for, one at a time, because each one applies to the whole domain (every other site and
// mailbox on it), not just to the CRM. With no terminal (CI, --yes) nothing is changed; it is all listed instead.
import { confirm, choose } from "./ask.mjs";
import {
  botFightModeOn,
  createTxtRecord,
  dnssecStatus,
  enableDnssec,
  setZoneSetting,
  txtRecords,
  zoneIdByName,
  zoneSetting,
} from "./cloudflare.mjs";
import { DMARC_POLICIES, MINIMUM_TLS_VERSION, dmarcRecordFor, isDmarcRecord, tlsNeedsRaise, zoneForHostname } from "./hardening-rules.mjs";

const ok = (m) => console.log(`[ok] ${m}`);
const warn = (m) => console.log(`[!] ${m}`);

/** What the deploy could not do itself; printed at the end as the dashboard checklist. */
class Checklist {
  items = [];
  add(item) {
    this.items.push(item);
  }
}

/**
 * Applies one change after the owner says yes. A 403 means the sign-in can't make it (`wrangler login` can't
 * change zone settings or DNS), so the item goes to the checklist with the API token permission it needs.
 */
async function offerChange({ interactive, checklist, question, todo, permission, apply }) {
  if (!interactive || !(await confirm(question))) {
    checklist.add(todo);
    return false;
  }
  try {
    await apply();
    return true;
  } catch (error) {
    if (error.status === 403 || error.status === 401) {
      warn(`Your Cloudflare sign-in can't make that change. A CLOUDFLARE_API_TOKEN with "${permission}" can.`);
    } else warn(`That change failed (${error.message}).`);
    checklist.add(todo);
    return false;
  }
}

/** Reads one thing; a failure leaves it unknown and puts it on the checklist instead of stopping the deploy. */
async function readOrList(read, checklist, todo) {
  try {
    return { known: true, value: await read() };
  } catch {
    checklist.add(todo);
    return { known: false, value: undefined };
  }
}

async function hardenHttps(zone, zoneId, context) {
  const https = await readOrList(() => zoneSetting(zoneId, "always_use_https"), context.checklist, `${zone}: turn on Always Use HTTPS (SSL/TLS > Edge Certificates).`);
  if (https.known && https.value === "on") ok(`${zone}: Always Use HTTPS is on.`);
  else if (https.known) {
    const changed = await offerChange({
      ...context,
      question: `${zone}: turn on Always Use HTTPS? It redirects plain http to https for every site on ${zone}.`,
      todo: `${zone}: turn on Always Use HTTPS (SSL/TLS > Edge Certificates).`,
      permission: "Zone Settings: Edit",
      apply: () => setZoneSetting(zoneId, "always_use_https", "on"),
    });
    if (changed) ok(`${zone}: Always Use HTTPS is on.`);
  }

  const tls = await readOrList(() => zoneSetting(zoneId, "min_tls_version"), context.checklist, `${zone}: set Minimum TLS Version to ${MINIMUM_TLS_VERSION} (SSL/TLS > Edge Certificates).`);
  if (tls.known && !tlsNeedsRaise(tls.value)) ok(`${zone}: minimum TLS is ${tls.value}.`);
  else if (tls.known) {
    const changed = await offerChange({
      ...context,
      question: `${zone}: raise the minimum TLS version from ${tls.value} to ${MINIMUM_TLS_VERSION}? Very old browsers and devices can then no longer connect to any site on ${zone}.`,
      todo: `${zone}: set Minimum TLS Version to ${MINIMUM_TLS_VERSION} (SSL/TLS > Edge Certificates).`,
      permission: "Zone Settings: Edit",
      apply: () => setZoneSetting(zoneId, "min_tls_version", MINIMUM_TLS_VERSION),
    });
    if (changed) ok(`${zone}: minimum TLS is ${MINIMUM_TLS_VERSION}.`);
  }
}

async function hardenDnssec(zone, zoneId, context) {
  const todo = `${zone}: turn on DNSSEC (DNS > Settings), then add the DS record it shows at your registrar.`;
  const status = await readOrList(() => dnssecStatus(zoneId), context.checklist, todo);
  if (!status.known) return;
  if (status.value === "active") return ok(`${zone}: DNSSEC is on.`);
  if (status.value === "pending") {
    context.checklist.add(`${zone}: DNSSEC is waiting for its DS record. Add the record shown in DNS > Settings at your registrar.`);
    return;
  }
  let ds = "";
  const changed = await offerChange({
    ...context,
    question: `${zone}: turn on DNSSEC? Unless ${zone} is registered with Cloudflare, you then add one DS record at your registrar.`,
    todo,
    permission: "Zone DNS Settings: Edit",
    apply: async () => {
      ds = await enableDnssec(zoneId);
    },
  });
  if (!changed) return;
  ok(`${zone}: DNSSEC turned on.`);
  // Not a secret: the DS record is public DNS data, meant to be copied to the registrar.
  if (ds) context.checklist.add(`${zone}: add this DS record at your registrar, unless Cloudflare is the registrar (then it is added for you):\n        ${ds}`);
}

/**
 * DMARC on the domain sign-in links come from. Receivers look first at _dmarc.<mail domain>, then at the
 * organisational domain's, so a record at either counts. An existing record is never replaced: the owner may
 * have tuned it for other mail on the domain, such as a hosted mailbox.
 */
async function hardenDmarc(mailDomain, mailZone, zoneId, context) {
  const names = [...new Set([`_dmarc.${mailDomain}`, `_dmarc.${mailZone}`])];
  const todo = `${mailDomain}: add a DMARC record, such as TXT _dmarc.${mailDomain} "${dmarcRecordFor("quarantine")}".`;
  const found = await readOrList(async () => (await Promise.all(names.map((n) => txtRecords(zoneId, n)))).flat(), context.checklist, todo);
  if (!found.known) return;
  if (found.value.some(isDmarcRecord)) return ok(`${mailDomain}: has a DMARC record.`);
  if (!context.interactive) return context.checklist.add(todo);

  console.log(`\n${mailDomain} has no DMARC record, so anyone can send mail that claims to come from it.`);
  console.log("    If other services send mail as this domain, make sure they pass SPF or DKIM first, or choose to only monitor.");
  const choices = [...DMARC_POLICIES.map((p) => (p === "quarantine" ? "Add one: spoofed mail goes to spam (p=quarantine)" : "Add one that only monitors (p=none)")), "Don't add one"];
  const picked = await choose("Add a DMARC record?", choices);
  if (picked === DMARC_POLICIES.length) return context.checklist.add(todo);
  const record = dmarcRecordFor(DMARC_POLICIES[picked]);
  try {
    await createTxtRecord(zoneId, `_dmarc.${mailDomain}`, record);
    ok(`${mailDomain}: added TXT _dmarc.${mailDomain} "${record}".`);
  } catch (error) {
    warn(error.status === 403 ? `Your Cloudflare sign-in can't add DNS records. A CLOUDFLARE_API_TOKEN with "DNS: Edit" can.` : `Adding the DMARC record failed (${error.message}).`);
    context.checklist.add(todo);
  }
}

async function checkBotFightMode(zone, zoneId, checklist) {
  try {
    if (await botFightModeOn(zoneId)) {
      warn(`${zone}: Bot Fight Mode is on. It blocks Stripe's webhooks and API clients; turn it off in Security > Bots.`);
      checklist.add(`${zone}: turn Bot Fight Mode off (Security > Bots).`);
    } else ok(`${zone}: Bot Fight Mode is off.`);
  } catch {
    checklist.add(`${zone}: check that Bot Fight Mode is off (Security > Bots); it blocks Stripe's webhooks and API clients.`);
  }
}

async function zoneId(accountId, zone, checklist) {
  try {
    return await zoneIdByName(accountId, zone);
  } catch (error) {
    warn(`Could not read ${zone} (${error.message}).`);
    checklist.add(`${zone}: check Always Use HTTPS, Minimum TLS ${MINIMUM_TLS_VERSION}, DNSSEC and DMARC in the dashboard.`);
    return null;
  }
}

/**
 * Checks and, with the owner's yes, fixes the settings around the CRM: HTTPS and TLS and Bot Fight Mode on the
 * CRM's own domain, DNSSEC on it and on the mail domain, DMARC on the mail domain. Never throws: the CRM is
 * already deployed by now, and nothing here should turn that into a failed run.
 */
export async function hardenDomains({ accountId, appHostname, mailDomain, zones, interactive }) {
  console.log("\nChecking the Cloudflare settings around the CRM...");
  const checklist = new Checklist();
  const context = { interactive, checklist };
  const appZone = zoneForHostname(appHostname, zones);
  const mailZone = zoneForHostname(mailDomain, zones);

  if (appZone) {
    const id = await zoneId(accountId, appZone, checklist);
    if (id) {
      await hardenHttps(appZone, id, context);
      await hardenDnssec(appZone, id, context);
      await checkBotFightMode(appZone, id, checklist);
    }
  }
  if (mailZone) {
    const id = await zoneId(accountId, mailZone, checklist);
    if (id) {
      if (mailZone !== appZone) await hardenDnssec(mailZone, id, context);
      await hardenDmarc(mailDomain, mailZone, id, context);
    }
  } else checklist.add(`${mailDomain}: make sure it has a DMARC record.`);

  // Plan-dependent, or not reachable with any token: always the owner's to set.
  if (appZone) {
    checklist.add(
      `${appZone}: turn on the WAF managed rules (Security > WAF > Managed rules) if your plan has them, with an exception that skips /hooks/stripe, /v1/ and /f/ so Stripe, the API and website forms keep working.`,
    );
  }
  checklist.add("Your Cloudflare login: turn on two-factor authentication (My Profile > Authentication).");

  console.log("\nStill to do in the Cloudflare dashboard:");
  for (const item of checklist.items) console.log(`  - ${item}`);
  console.log("");
}
