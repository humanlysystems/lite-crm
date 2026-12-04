import { z } from "zod";

/** Longest LinkedIn URL kept on a contact (contacts.linkedin_url). */
export const MAX_LINKEDIN_URL_LENGTH = 300;

/**
 * A contact's LinkedIn link: empty, or an https URL. The value is rendered as a link in the app, so any other
 * scheme (javascript:, data:, plain http) is refused. Shared by the contact form and the CSV importer so the
 * two ways in can't drift apart.
 */
export const LinkedInUrlSchema = z.union([z.literal(""), z.url({ protocol: /^https$/ }).max(MAX_LINKEDIN_URL_LENGTH)]);

export function isAllowedLinkedInUrl(value: string): boolean {
  return LinkedInUrlSchema.safeParse(value).success;
}
