import { Hono } from "hono";
import type { AppEnv } from "../types";
import { HONEYPOT_FIELD } from "./form-route";
import { loadLiveForm } from "./repo";

interface EmbedConfig {
  action: string;
  turnstileSiteKey: string | null;
  honeypot: string;
}

/** JSON inside a <script>-loaded file: "<" is escaped so no value can close a tag on the host page. */
const safeJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * The browser side of the embed. Plain ES2017, no dependencies, runs on the customer's page:
 * - renders into <div data-lite-crm-form> if the page has one, else right after this script tag;
 * - adds utm_* from the page URL, the referrer and the page itself, so the lead keeps its source;
 * - posts as a simple (no-preflight) urlencoded fetch and asks for JSON back;
 * - every element has an lcrm- class so the site can style it; nothing global is touched.
 */
function embedScript(config: EmbedConfig): string {
  return `(function () {
  "use strict";
  var config = ${safeJson(config)};
  var script = document.currentScript;
  var mount = document.querySelector("[data-lite-crm-form]");
  if (!mount) { mount = document.createElement("div"); script.parentNode.insertBefore(mount, script.nextSibling); }

  function field(name, label, type, required) {
    var wrap = document.createElement("label");
    wrap.className = "lcrm-field";
    wrap.appendChild(document.createTextNode(label));
    var input = document.createElement(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") input.type = type;
    input.name = name;
    input.className = "lcrm-input";
    if (required) input.required = true;
    wrap.appendChild(input);
    return wrap;
  }

  var form = document.createElement("form");
  form.className = "lcrm-form";
  form.noValidate = false;
  form.appendChild(field("name", "Name", "text", true));
  form.appendChild(field("email", "Email", "email", true));
  form.appendChild(field("company", "Company", "text", false));
  form.appendChild(field("message", "Message", "textarea", false));

  var trap = document.createElement("input");
  trap.type = "text"; trap.name = config.honeypot; trap.tabIndex = -1; trap.autocomplete = "off";
  trap.setAttribute("aria-hidden", "true");
  trap.style.cssText = "position:absolute;left:-9999px;width:1px;height:1px;opacity:0";
  form.appendChild(trap);

  if (config.turnstileSiteKey) {
    var widget = document.createElement("div");
    widget.className = "cf-turnstile lcrm-bot-check";
    widget.setAttribute("data-sitekey", config.turnstileSiteKey);
    form.appendChild(widget);
    if (!document.querySelector('script[src^="https://challenges.cloudflare.com/turnstile/"]')) {
      var ts = document.createElement("script");
      ts.src = "https://challenges.cloudflare.com/turnstile/v0/api.js";
      ts.async = true; ts.defer = true;
      document.head.appendChild(ts);
    }
  }

  var status = document.createElement("p");
  status.className = "lcrm-status";
  status.setAttribute("role", "status");
  var button = document.createElement("button");
  button.type = "submit"; button.className = "lcrm-submit"; button.textContent = "Send";
  form.appendChild(button);
  form.appendChild(status);
  mount.appendChild(form);

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var body = new URLSearchParams(new FormData(form));
    var params = new URLSearchParams(location.search);
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach(function (key) {
      if (params.get(key)) body.set(key, params.get(key));
    });
    if (document.referrer) body.set("referrer", document.referrer);
    body.set("landing_page", location.href);
    button.disabled = true;
    status.textContent = "Sending…";
    fetch(config.action, { method: "POST", body: body, headers: { Accept: "application/json" } })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (result) {
        if (result.ok) { form.replaceChildren(status); status.textContent = "Thanks, we got it. Someone will be in touch soon."; return; }
        status.textContent = (result.data && result.data.error && result.data.error.message) || "This didn't go through. Try again.";
        button.disabled = false;
        if (window.turnstile) window.turnstile.reset();
      })
      .catch(function () { status.textContent = "This didn't go through. Check your connection and try again."; button.disabled = false; });
  });
})();
`;
}

export const embedRoutes = new Hono<AppEnv>().get("/embed.js", async (c) => {
  const formId = c.req.query("form") ?? "";
  const live = formId ? await loadLiveForm(c.env.DB, formId) : null;
  const headers = { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" };
  if (!live) {
    return c.body(`console.warn("Lite CRM: this form isn't available. Check the form id in the embed code.");\n`, 404, headers);
  }
  const config: EmbedConfig = {
    action: `${c.env.APP_ORIGIN}/f/${live.form.id}`,
    turnstileSiteKey: live.site.turnstile === 1 ? c.env.TURNSTILE_SITE_KEY : null,
    honeypot: HONEYPOT_FIELD,
  };
  return c.body(embedScript(config), 200, headers);
});
