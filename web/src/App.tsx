import { useCallback, useEffect, useState } from "react";
import { ApiError, api, msSinceServerContact, probeSession } from "./lib/api";
import { errorMessage } from "./lib/errors";
import { navigate, usePath } from "./lib/router";
import { listenForPasskeyRequired, listenForSignedOut } from "./lib/session-events";
import type { Me } from "./lib/types";
import { LinkLanding } from "./screens/LinkLanding";
import { PasskeyRequired } from "./screens/PasskeyRequired";
import { Shell } from "./screens/Shell";
import { SignIn } from "./screens/SignIn";

type Session = { state: "loading" } | { state: "signed_out" } | { state: "signed_in"; me: Me } | { state: "error"; message: string };

const SIGNED_OUT_PATHS = new Set(["/sign-in", "/auth/link"]);
/** Matches IDLE_LIMIT_MS in src/auth/sessions.ts. */
const SESSION_IDLE_MS = 15 * 60_000;

export function App() {
  const path = usePath();
  const [session, setSession] = useState<Session>({ state: "loading" });

  const refresh = useCallback(async () => {
    try {
      setSession({ state: "signed_in", me: await api<Me>("GET", "/api/me") });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setSession({ state: "signed_out" });
      else setSession({ state: "error", message: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A 401 from any screen, or Sign out in another tab, drops the signed-in app (and all data it holds in memory).
  useEffect(() => listenForSignedOut(() => setSession({ state: "signed_out" })), []);
  // The passkey requirement was turned on mid-session: reload who we are, which then shows PasskeyRequired.
  useEffect(() => listenForPasskeyRequired(() => void refresh()), [refresh]);

  // The server ends a session after 15 minutes without a request. Without this, an unattended screen would keep
  // showing CRM data until someone clicks. Once this tab has been idle that long, ask the server with the probe,
  // which doesn't count as use: GET /api/me would renew the session, and two idle tabs would keep it alive.
  useEffect(() => {
    if (session.state !== "signed_in") return;
    const timer = window.setInterval(() => {
      if (msSinceServerContact() > SESSION_IDLE_MS) void probeSession();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [session.state, refresh]);

  // Back/forward can restore this page from the browser's memory (bfcache) after a sign-out. Hide it until the
  // server says the session is still alive, so no signed-in content shows to whoever is at the keyboard.
  useEffect(() => {
    function recheckRestoredPage(event: PageTransitionEvent) {
      if (!event.persisted) return;
      setSession({ state: "loading" });
      void refresh();
    }
    window.addEventListener("pageshow", recheckRestoredPage);
    return () => window.removeEventListener("pageshow", recheckRestoredPage);
  }, [refresh]);

  // Tabs read well once signed in; the sign-in screen never names the company.
  useEffect(() => {
    document.title = session.state === "signed_in" ? (session.me.company.name ?? "Lite CRM") : "Sign in";
  }, [session]);

  // Redirects live in an effect, never in render.
  useEffect(() => {
    if (session.state === "signed_out" && !SIGNED_OUT_PATHS.has(path)) navigate("/sign-in", { replace: true });
    if (session.state === "signed_in" && (path === "/" || path === "/sign-in")) navigate("/leads", { replace: true });
  }, [session.state, path]);

  // Before the session checks, so a signed-in person opening a new link still sees it.
  if (path === "/auth/link") return <LinkLanding onSignedIn={refresh} />;
  if (session.state === "loading") return null;
  if (session.state === "error") {
    return (
      <div className="empty">
        <b>{session.message}</b>
        <button className="btn" type="button" onClick={() => void refresh()}>
          Try again
        </button>
      </div>
    );
  }
  if (session.state === "signed_out") return <SignIn onSignedIn={refresh} />;
  if (session.me.mustAddPasskey) return <PasskeyRequired onAdded={refresh} />;
  return (
    <Shell
      me={session.me}
      onCompanySaved={(name) => setSession({ state: "signed_in", me: { ...session.me, company: { name } } })}
    />
  );
}
