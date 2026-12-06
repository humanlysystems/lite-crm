import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { SignInLayout } from "../components/SignInLayout";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { linkAllowedAt, rememberLinkSent } from "../lib/link-cooldown";
import { signInWithPasskey } from "../lib/passkey";
import { BotCheck } from "../lib/turnstile";

type Step = { kind: "email" } | { kind: "choose"; passkey: boolean } | { kind: "sent" };

export function SignIn({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>({ kind: "email" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const botContainer = useRef<HTMLDivElement>(null);
  const botCheck = useRef<BotCheck | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  /** Set by "Use a different email", so the email field takes focus once it is back on screen. */
  const refocusEmail = useRef(false);
  const [emailDomain, setEmailDomain] = useState("company.com");
  /** When this email may ask for another link (link-cooldown.ts); null when it may now. */
  const [linkAllowedFrom, setLinkAllowedFrom] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Re-check the hold whenever the email changes, and tick once a minute while one is on.
  useEffect(() => {
    let cancelled = false;
    void linkAllowedAt(email).then((at) => !cancelled && setLinkAllowedFrom(at));
    return () => {
      cancelled = true;
    };
  }, [email, step.kind]);
  useEffect(() => {
    if (linkAllowedFrom === null) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= linkAllowedFrom) setLinkAllowedFrom(null);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [linkAllowedFrom]);
  const linkHeld = linkAllowedFrom !== null && linkAllowedFrom > now;
  const minutesLeft = linkAllowedFrom === null ? 0 : Math.max(1, Math.ceil((linkAllowedFrom - now) / 60_000));

  useEffect(() => {
    let cancelled = false;
    api<{ turnstileSiteKey: string; emailDomain?: string }>("GET", "/api/public-config")
      .then(({ turnstileSiteKey, emailDomain: domain }) => {
        if (!cancelled && domain) setEmailDomain(domain);
        if (!cancelled && botContainer.current) botCheck.current = new BotCheck(botContainer.current, turnstileSiteKey);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
    return () => {
      cancelled = true;
      botCheck.current?.dispose();
    };
  }, []);

  // As in the mock: after Continue, focus moves to the first choice; back from "Check your email", the email
  // field is focused with its text selected, ready to fix or replace.
  useEffect(() => {
    if (step.kind === "choose") firstChoice.current?.focus();
    if (step.kind === "email" && refocusEmail.current) {
      refocusEmail.current = false;
      emailInput.current?.focus();
      emailInput.current?.select();
    }
  }, [step]);

  /** Runs one bot-checked request; every request needs its own Turnstile token. */
  async function withToken(run: (token: string) => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      if (!botCheck.current) throw new Error("bot_check");
      await run(await botCheck.current.token());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function submitEmail(event: FormEvent) {
    event.preventDefault();
    void withToken(async (turnstileToken) => {
      const { passkey } = await api<{ passkey: boolean }>("POST", "/api/auth/start", { email, turnstileToken });
      // Without WebAuthn in this browser the passkey button could never work, so it isn't offered.
      const offerPasskey = passkey && browserSupportsWebAuthn();
      if (offerPasskey && (await tryPasskeyAtOnce())) return;
      setStep({ kind: "choose", passkey: offerPasskey });
    });
  }

  /**
   * With a passkey on file, its prompt opens straight after Continue, saving a click. If the person cancels it, or
   * it fails, the choices show instead: the passkey again or an email link. Cancelling is a choice, not an error.
   * Some browsers open the prompt only from a click; there it fails at once and the choices show, as before.
   */
  async function tryPasskeyAtOnce(): Promise<boolean> {
    try {
      if (!botCheck.current) return false;
      await signInWithPasskey(email, await botCheck.current.token());
      await onSignedIn();
      return true;
    } catch (e) {
      if (!(e instanceof Error && e.name === "NotAllowedError")) setError(errorMessage(e));
      return false;
    }
  }

  const sendLink = () =>
    withToken(async (turnstileToken) => {
      await api("POST", "/api/auth/link", { email, turnstileToken });
      await rememberLinkSent(email);
      setStep({ kind: "sent" });
    });

  const usePasskey = () =>
    withToken(async (turnstileToken) => {
      await signInWithPasskey(email, turnstileToken);
      await onSignedIn();
    });

  /** Back to the email step with the email kept, as in the mock. */
  function backToEmailStep() {
    setError("");
    refocusEmail.current = true;
    setStep({ kind: "email" });
  }

  return (
    <SignInLayout>
      {step.kind === "sent" ? (
        <div className="sent" aria-live="polite">
          <div className="bubble">
            <Icon name="mail" />
          </div>
          <h1>Check your email</h1>
          <p className="lead" style={{ marginBottom: 20 }}>
            We sent a sign-in link to <b style={{ color: "var(--ink)" }}>{email}</b>. Open it on this device.
          </p>
          <button className="btn quiet" type="button" onClick={backToEmailStep}>
            Use a different email
          </button>
        </div>
      ) : (
        <div>
          <h1>Sign in</h1>
          <p className="lead">Use your work email.</p>
          <form className={busy ? "email-field busy" : "email-field"} onSubmit={submitEmail} autoComplete="on" aria-busy={busy}>
            <label className="sr-only" htmlFor="email">
              Work email
            </label>
            <input
              ref={emailInput}
              id="email"
              type="email"
              inputMode="email"
              autoComplete="username webauthn"
              placeholder={`name@${emailDomain}`}
              required
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                // Options belong to the email they were fetched for; editing it asks again.
                if (step.kind === "choose") setStep({ kind: "email" });
              }}
            />
            {busy && <span className="working" role="status" aria-label="Working…" />}
            <button className="go" type="submit" aria-label="Continue" disabled={busy}>
              <Icon name="arrow" />
            </button>
          </form>
          {step.kind === "choose" && (
            <div className="choices">
              {step.passkey && (
                <button ref={firstChoice} className="btn primary lg" type="button" onClick={() => void usePasskey()} disabled={busy}>
                  <Icon name="key" />
                  Sign in with passkey
                </button>
              )}
              <button
                ref={step.passkey ? undefined : firstChoice}
                className={step.passkey ? "btn lg" : "btn primary lg"}
                type="button"
                onClick={() => void sendLink()}
                disabled={busy || linkHeld}
              >
                Sign in
              </button>
              <p className="hint" aria-live="polite">
                {linkHeld
                  ? `A link was sent to this email. Use it, or ask for another in ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}.`
                  : "Sign in emails you a link that works once, for 15 minutes."}
              </p>
            </div>
          )}
        </div>
      )}
      <div ref={botContainer} className="bot-check" />
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </SignInLayout>
  );
}
