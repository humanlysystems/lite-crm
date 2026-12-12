import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { SignInLayout } from "../components/SignInLayout";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { addPasskey } from "../lib/passkey";
import { Link, navigate } from "../lib/router";
import type { Me } from "../lib/types";

type Step = "confirm" | "busy" | "offer_passkey" | "adding" | "error";

// Read once at module load: the effect below wipes the fragment, and StrictMode renders twice.
const tokenFromUrl = () => new URLSearchParams(location.hash.slice(1)).get("token");

/**
 * /auth/link#token=…  The token sits in the fragment (never sent to servers or in Referer). Signing in needs a click,
 * so mail scanners that open links can't use it up (design §4).
 */
export function LinkLanding({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [token] = useState(tokenFromUrl);
  const [step, setStep] = useState<Step>(token ? "confirm" : "error");
  const [error, setError] = useState(token ? "" : "This sign-in link is incomplete. Request a new one.");
  // The account the link signs into, shown before the click (mock link-landing-account): a link someone else sent
  // can't sign this browser in to their account unnoticed.
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    // Drop the token from the address bar and history straight away.
    if (location.hash) history.replaceState(null, "", "/auth/link");
  }, []);

  useEffect(() => {
    if (!token) return;
    api<{ email: string }>("POST", "/api/auth/link-account", { token }).then(
      (account) => setEmail(account.email),
      (e: unknown) => {
        setError(errorMessage(e));
        setStep("error");
      },
    );
  }, [token]);

  async function finish() {
    await onSignedIn();
    navigate("/leads", { replace: true });
  }

  async function redeem() {
    setStep("busy");
    setError("");
    try {
      await api("POST", "/api/auth/redeem", { token });
      const [{ passkeys }, me] = await Promise.all([api<{ passkeys: unknown[] }>("GET", "/api/passkeys"), api<Me>("GET", "/api/me")]);
      // When a passkey is required, the app itself shows PasskeyRequired (no "Not now" there).
      if (passkeys.length === 0 && !me.mustAddPasskey && browserSupportsWebAuthn()) setStep("offer_passkey");
      else await finish();
    } catch (e) {
      setError(errorMessage(e));
      setStep("error");
    }
  }

  async function add() {
    setStep("adding");
    setError("");
    try {
      await addPasskey("Passkey");
      await finish();
    } catch (e) {
      setError(errorMessage(e));
      setStep("offer_passkey");
    }
  }

  return (
    <SignInLayout>
      {step === "offer_passkey" || step === "adding" ? (
        <div>
          <h1>Add a passkey?</h1>
          <p className="lead">Next time, sign in with your fingerprint, face or device PIN instead of waiting for an email.</p>
          <div className="choices">
            <button className="btn primary lg" type="button" onClick={() => void add()} disabled={step === "adding"}>
              <Icon name="key" />
              Add passkey
            </button>
            <button className="btn lg" type="button" onClick={() => void finish()} disabled={step === "adding"}>
              Not now
            </button>
          </div>
        </div>
      ) : (
        <div>
          <h1>Sign in</h1>
          {step === "error" ? (
            <p className="lead">
              <Link to="/sign-in">Request a new link</Link>
            </p>
          ) : (
            <>
              <p className="lead">
                Continue to sign in as <b>{email ?? "…"}</b> on this device.
              </p>
              <button className="btn primary lg" type="button" onClick={() => void redeem()} disabled={step === "busy" || !email}>
                Sign in
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </SignInLayout>
  );
}
