export type Role = "admin" | "manager" | "sales" | "accounts" | "viewer";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface AppEnv {
  Bindings: Env;
  Variables: {
    requestId: string;
    // Set by requireUser. Routes that read it must sit behind requireUser.
    user: SessionUser;
    sessionHash: string;
    // Set lazily by ownerScope (src/crm/visibility.ts): undefined until first read this request.
    ownerScope: string | null | undefined;
  };
}
