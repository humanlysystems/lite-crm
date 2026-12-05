import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useState } from "react";
import { Icon } from "../components/Icon";
import { SignInLayout } from "../components/SignInLayout";
import { errorMessage } from "../lib/errors";
import { addPasskey } from "../lib/passkey";
import { signOutAndGoToSignIn } from "../lib/sign-out";

/**
 * Shown instead of the app when the organisation requires a passkey for this person and they have none yet
 * (just invited, or reset after losing a device). The server refuses everything else until one exists.
 */
export function PasskeyRequired({ onAdded }: { onAdded: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const supported = browserSupportsWebAuthn();

  async function add() {
    setBusy(true);
    setError("");
    try {
      await addPasskey("Passkey");
      await onAdded();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <SignInLayout>
      <div>
        <h1>Add a passkey to continue</h1>
        <p className="lead">
          Your organisation signs in with passkeys. Add one on this device with your fingerprint, face or device PIN. From then on, sign in with it
          instead of an emailed link.
        </p>
        {supported ? (
          <div className="choices">
            <button className="btn primary lg" type="button" onClick={() => void add()} disabled={busy}>
              <Icon name="key" />
              Add passkey
            </button>
            <button className="btn lg" type="button" onClick={() => void signOutAndGoToSignIn()} disabled={busy}>
              Sign out
            </button>
          </div>
        ) : (
          <>
            <p className="lead">This browser can't make passkeys. Open the sign-in link on a phone or computer that can, or update this browser.</p>
            <button className="btn lg" type="button" onClick={() => void signOutAndGoToSignIn()}>
              Sign out
            </button>
          </>
        )}
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </SignInLayout>
  );
}
