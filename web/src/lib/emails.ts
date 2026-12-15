import { api } from "./api";

/** A shared email template (Settings › Email templates). `canEdit`: its author or an Admin. */
export interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
  author: { id: string; name: string } | null;
  canEdit: boolean;
  updatedAt: string;
}

export interface EmailRecipient {
  id: string;
  name: string;
  email: string;
}

/** The fields a template can hold, as the buttons under its text insert them (mock frame 6). */
export const EMAIL_FIELD_BUTTONS: { label: string; field: string }[] = [
  { label: "First name", field: "client.first_name" },
  { label: "Full name", field: "client.name" },
  { label: "Their company", field: "client.company" },
  { label: "Deal name", field: "deal.name" },
  { label: "Your name", field: "sender.name" },
  { label: "Your email", field: "sender.email" },
  { label: "Your company", field: "company.name" },
];

export const fetchEmailTemplates = async () => (await api<{ templates: EmailTemplate[] }>("GET", "/api/email-templates")).templates;

/** Every {{…}} still in the text, once each, in order; the server refuses Send while any is left. */
export function leftToFill(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)].map((m) => m[1]!))];
}
