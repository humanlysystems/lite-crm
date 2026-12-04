import type { ReactNode } from "react";
import { Scene } from "./Scene";

/** Landscape on the left, card on the right (stacked on phones). Never shows the company name (design §1). */
export function SignInLayout({ children }: { children: ReactNode }) {
  return (
    <div className="signin">
      <Scene />
      <div className="signin-side">
        <div className="signin-card">
          <img className="app-logo" src="/logo.svg" alt="Lite CRM" width={105} height={30} />
          {children}
        </div>
        <div className="footnote">
          <div>Only people invited by an admin can sign in.</div>
          <div className="links">
            {/* Full page loads: the Worker serves these, not the React app. */}
            <a href="/privacy">Privacy</a>
            <a href="/terms">Terms</a>
            <a href="/security">Security</a>
          </div>
          <div>
            <a href="https://litecrm.org" target="_blank" rel="noopener">
              Lite CRM is free and open source.
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
