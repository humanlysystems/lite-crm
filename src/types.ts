export type Role = "admin" | "manager" | "sales" | "accounts" | "viewer";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  /** Main role: Admin checks, the passkey rule and the last-Admin guard read this one. */
  role: Role;
  /** Main role plus extra roles; what the person may do is everything any of these allows (src/auth/roles.ts). */
  roles: Role[];
}

export interface AppEnv {
  Bindings: Env;
  Variables: {
    requestId: string;
    // Set by requireUser. Routes that read it must sit behind requireUser.
    user: SessionUser;
    sessionHash: string;
    // ISO time the current session was created (the sign-in moment). Set by requireUser.
    sessionCreatedAt: string;
    // Set by requireUser: the passkey policy covers this person and they have none yet.
    mustAddPasskey: boolean;
    // Set lazily by ownerScope (src/crm/visibility.ts): undefined until first read this request.
    ownerScope: string | null | undefined;
  };
}
