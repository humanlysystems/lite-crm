import { Fragment, useEffect } from "react";
import { Link, navigate } from "../../lib/router";
import type { Me } from "../../lib/types";
import { ApiKeysPane } from "./ApiKeysPane";
import { CurrenciesPane } from "./CurrenciesPane";
import { EmailIntakePane } from "./EmailIntakePane";
import { PeoplePane } from "./PeoplePane";
import { ProfilePane } from "./ProfilePane";
import { SitesPane } from "./SitesPane";
import { StagesPane } from "./StagesPane";
import { WebhooksPane } from "./WebhooksPane";

interface PaneLink {
  path: string;
  label: string;
  adminOnly: boolean;
  /** Heading the link sits under in the nav, as in the mock. */
  group: "Workspace" | "Lead capture";
}

// Billing and documents panes arrive with Plans 9 and 10.
const PANES: PaneLink[] = [
  { path: "/settings/profile", label: "Your profile", adminOnly: false, group: "Workspace" },
  { path: "/settings/currencies", label: "Currencies", adminOnly: true, group: "Workspace" },
  { path: "/settings/stages", label: "Pipeline stages", adminOnly: true, group: "Workspace" },
  { path: "/settings/people", label: "People", adminOnly: true, group: "Workspace" },
  { path: "/settings/sites", label: "Websites and forms", adminOnly: true, group: "Lead capture" },
  { path: "/settings/api-keys", label: "API keys", adminOnly: true, group: "Lead capture" },
  { path: "/settings/webhooks", label: "Webhooks", adminOnly: true, group: "Lead capture" },
  { path: "/settings/email", label: "Email to lead", adminOnly: true, group: "Lead capture" },
];

export function Settings({ me, path }: { me: Me; path: string }) {
  const visible = PANES.filter((p) => !p.adminOnly || me.user.role === "admin");
  const pane = visible.find((p) => p.path === path);
  const groups = new Set(visible.map((p) => p.group)).size;

  useEffect(() => {
    // /settings, or a pane this role can't open, goes to the first pane they can.
    if (!pane) navigate(visible[0]!.path, { replace: true });
  }, [pane, visible]);

  return (
    <>
      <div className="toolbar">
        <h2>Settings</h2>
      </div>
      <div className="content">
        <div className="settings">
          <nav aria-label="Settings">
            {visible.map((p, i) => (
              <Fragment key={p.path}>
                {/* A group heading only when there's more than one group to tell apart. */}
                {groups > 1 && p.group !== visible[i - 1]?.group && <div className="group">{p.group}</div>}
                <Link to={p.path} aria-current={p.path === path ? "page" : undefined}>
                  {p.label}
                </Link>
              </Fragment>
            ))}
          </nav>
          <div>
            {pane?.path === "/settings/profile" && <ProfilePane me={me} />}
            {pane?.path === "/settings/currencies" && <CurrenciesPane />}
            {pane?.path === "/settings/stages" && <StagesPane />}
            {pane?.path === "/settings/people" && <PeoplePane me={me} />}
            {pane?.path === "/settings/sites" && <SitesPane />}
            {pane?.path === "/settings/api-keys" && <ApiKeysPane />}
            {pane?.path === "/settings/webhooks" && <WebhooksPane />}
            {pane?.path === "/settings/email" && <EmailIntakePane />}
          </div>
        </div>
      </div>
    </>
  );
}
