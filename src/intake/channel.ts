/**
 * Where a lead came from, in words a salesperson uses. Derived from utm_medium first (the site owner tagged
 * it on purpose), then from the referrer's host. Never typed by hand, so every source labels the same way.
 */
export const CHANNELS = {
  paidSearch: "Paid search",
  paidSocial: "Paid social",
  organicSearch: "Organic search",
  aiReferral: "AI referral",
  social: "Social",
  email: "Email",
  referral: "Referral",
  direct: "Direct or unknown",
} as const;

const PAID_SEARCH_MEDIUMS = new Set(["cpc", "ppc", "paid", "paidsearch", "paid_search", "sem"]);
const PAID_SOCIAL_MEDIUMS = new Set(["paid_social", "paidsocial", "social_paid", "cpm"]);
const SOCIAL_MEDIUMS = new Set(["social", "social_media", "sm"]);

const SEARCH_HOSTS = ["google.", "bing.com", "duckduckgo.com", "yahoo.", "yandex.", "baidu.com", "ecosia.org", "search.brave.com", "startpage.com"];
const AI_HOSTS = ["chatgpt.com", "chat.openai.com", "perplexity.ai", "claude.ai", "gemini.google.com", "copilot.microsoft.com", "you.com", "phind.com"];
const SOCIAL_HOSTS = ["linkedin.com", "lnkd.in", "facebook.com", "fb.com", "instagram.com", "x.com", "twitter.com", "t.co", "reddit.com", "youtube.com", "tiktok.com"];

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

const hostMatches = (host: string, list: string[]) =>
  list.some((entry) => (entry.endsWith(".") ? host.startsWith(entry) || host.includes(`.${entry}`) : host === entry || host.endsWith(`.${entry}`)));

/** `ownHosts` are the site's own hostnames: a referrer from the same site is internal navigation, not a referral. */
export function deriveChannel(input: { utmMedium?: string; referrer?: string }, ownHosts: string[] = []): string {
  const medium = (input.utmMedium ?? "").trim().toLowerCase();
  if (medium) {
    if (PAID_SEARCH_MEDIUMS.has(medium)) return CHANNELS.paidSearch;
    if (PAID_SOCIAL_MEDIUMS.has(medium)) return CHANNELS.paidSocial;
    if (medium === "email" || medium === "newsletter") return CHANNELS.email;
    if (SOCIAL_MEDIUMS.has(medium)) return CHANNELS.social;
  }
  const host = input.referrer ? hostOf(input.referrer) : null;
  if (!host || ownHosts.includes(host)) return CHANNELS.direct;
  // AI first: gemini.google.com would otherwise read as Google search.
  if (hostMatches(host, AI_HOSTS)) return CHANNELS.aiReferral;
  if (hostMatches(host, SEARCH_HOSTS)) return CHANNELS.organicSearch;
  if (hostMatches(host, SOCIAL_HOSTS)) return CHANNELS.social;
  return CHANNELS.referral;
}
