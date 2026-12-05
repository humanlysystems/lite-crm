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
/** The shortest idle limit an Admin can choose (IDLE_MINUTE_CHOICES in src/auth/session-limits.ts). */
const SHORTEST_IDLE_MS = 15 * 60_000;
const RECHECK_MS = 5 * 60_000;
const TICK_MS = 30_000;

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

  const idleMinutes = session.state === "signed_in" ? session.me.sessionIdleMinutes : 0;
  // The server ends a session after the Admin's idle limit (15 minutes unless changed in Settings › Security).
  // Without this, an unattended screen would keep showing CRM data until someone clicks. Once this tab has been idle that long, ask the server with the probe,
  // which doesn't count as use: GET /api/me would renew the session, and two idle tabs would keep it alive.
  // The limit this tab loaded can be out of date (an Admin may shorten it), so past the shortest possible limit
  // the tab also asks every few minutes, whatever limit it last heard.
  useEffect(() => {
    if (!idleMinutes) return;
    const idleMs = idleMinutes * 60_000;
    let lastProbeMs = 0;
    const timer = window.setInterval(() => {
      const now = Date.now();
      const idle = msSinceServerContact();
      if (idle <= SHORTEST_IDLE_MS) return;
      // Once when the tab crosses the limit it knows, then every few minutes while it stays idle.
      const crossedLimitAt = now - (idle - idleMs);
      const dueByLimit = idle > idleMs && lastProbeMs < crossedLimitAt;
      const dueByRecheck = now - lastProbeMs >= RECHECK_MS - TICK_MS / 2;
      if (!dueByLimit && !dueByRecheck) return;
      lastProbeMs = now;
      void probeSession();
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [idleMinutes]);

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
      // Only the company changes, on whatever `me` holds by then: a save that lands late must not bring back
      // profile values saved since.
      onCompanySaved={(name) => setSession((current) => (current.state === "signed_in" ? { ...current, me: { ...current.me, company: { name } } } : current))}
      onMeChanged={(change) => setSession((current) => (current.state === "signed_in" ? { ...current, me: change(current.me) } : current))}
    />
  );
}
