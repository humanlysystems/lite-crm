interface SignInEmail {
  to: string;
  rawToken: string;
  purpose: "sign_in" | "invite";
}

/**
 * The token sits in the URL fragment, which browsers never send to servers or in Referer headers.
 * The page at /auth/link (Plan 2) reads it and POSTs to /api/auth/redeem after the person presses Sign in,
 * so mail scanners that open links cannot use the token up.
 */
export async function sendSignInEmail(env: Env, mail: SignInEmail): Promise<void> {
  const link = `${env.APP_ORIGIN}/auth/link#token=${mail.rawToken}`;
  const subject = mail.purpose === "invite" ? `You're invited to ${env.APP_NAME}` : `Your ${env.APP_NAME} sign-in link`;
  const validity = mail.purpose === "invite" ? "It works once, for 3 days." : "It works once, for 15 minutes.";
  const text = `${subject}\n\nOpen this link to sign in:\n${link}\n\n${validity}\nIf you didn't ask for this, ignore this email.`;
  await env.EMAIL.send({
    from: { email: env.MAIL_FROM, name: env.APP_NAME },
    to: mail.to,
    subject,
    text,
  });
}
