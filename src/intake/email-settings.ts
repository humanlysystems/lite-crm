import { getSetting } from "../settings-repo";

export const EMAIL_INTAKE_KEY = "email_intake";

export interface EmailIntakeSettings {
  /** Lowercased addresses the email() handler accepts mail for, e.g. "leads@acme.example". Empty = off. */
  addresses: string[];
}

export async function getEmailIntake(db: D1Database): Promise<EmailIntakeSettings> {
  const raw = await getSetting(db, EMAIL_INTAKE_KEY);
  const value = raw ? (JSON.parse(raw) as Partial<EmailIntakeSettings>) : {};
  return { addresses: Array.isArray(value.addresses) ? value.addresses : [] };
}
