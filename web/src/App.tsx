import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./lib/api";
import { errorMessage } from "./lib/errors";
import { navigate, usePath } from "./lib/router";
import type { Me } from "./lib/types";
import { LinkLanding } from "./screens/LinkLanding";
import { SignIn } from "./screens/SignIn";

type Session = { state: "loading" } | { state: "signed_out" } | { state: "signed_in"; me: Me } | { state: "error"; message: string };

const SIGNED_OUT_PATHS = new Set(["/sign-in", "/auth/link"]);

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
  return <p>Signed in as {session.me.user.email}</p>; // Replaced by the shell in Task 8.
}
