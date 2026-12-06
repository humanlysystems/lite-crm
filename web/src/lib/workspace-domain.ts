import { useEffect, useState } from "react";
import { api } from "./api";

/**
 * This install's own email domain (the domain it sends from, MAIL_FROM), or null while that is still the example
 * config. Read once per page load: it only changes with a redeploy.
 */
let loading: Promise<string | null> | null = null;
function loadWorkspaceDomain(): Promise<string | null> {
  loading ??= api<{ workspaceDomain: string | null }>("GET", "/api/public-config")
    .then((config) => config.workspaceDomain ?? null)
    .catch(() => {
      loading = null; // A failed read is tried again next time; meanwhile no warning shows.
      return null;
    });
  return loading;
}

export function useWorkspaceDomain(): string | null {
  const [domain, setDomain] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadWorkspaceDomain().then((d) => !cancelled && setDomain(d));
    return () => {
      cancelled = true;
    };
  }, []);
  return domain;
}

const COMPLETE_EMAIL = /^[^@\s]+@([^@\s]+\.[^@\s]+)$/;

/**
 * The domain of `email` when it is a complete address outside `workspaceDomain` (subdomains count as inside:
 * ops.acme.com is inside acme.com); null when it is inside, incomplete, or there is no workspace domain.
 */
export function domainOutsideWorkspace(email: string, workspaceDomain: string | null): string | null {
  if (!workspaceDomain) return null;
  const domain = COMPLETE_EMAIL.exec(email.trim())?.[1]?.toLowerCase().replace(/\.$/, "");
  if (!domain) return null;
  return domain === workspaceDomain || domain.endsWith(`.${workspaceDomain}`) ? null : domain;
}
