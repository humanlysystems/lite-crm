import { type FormEvent, useEffect, useState } from "react";
import { CompanyPicker } from "../../components/CompanyPicker";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type Lead, type Owner, type TeamMember, announceLeadsChanged, leadName } from "../../lib/crm";
import { newDealCurrency, useProfiles } from "../../lib/business-profiles";
import { type Stage, loadStages, useCurrencies } from "../../lib/deals";
import { personLabel } from "../../lib/directory";
import { errorMessage } from "../../lib/errors";
import { joinNames } from "../../lib/format";
import { parseMoney } from "../../lib/money";
import { navigate } from "../../lib/router";

/**
 * Mock lead-teams, frame 3: the lead's team becomes the deal's team, less the deal's owner, who is never on it.
 * Nothing to choose, so a lead with no one else on it shows nothing.
 */
function DealTeamLine({ owner, team }: { owner: Owner; team: TeamMember[] }) {
  const joining = team.filter((member) => member.id !== owner.id).map(personLabel);
  if (joining.length === 0) return null;
  return (
    <p className="faint" style={{ fontSize: ".8125rem", margin: "4px 0 0" }}>
      {personLabel(owner)} owns the deal. {joinNames(joining)} {joining.length === 1 ? "joins" : "join"} its team.
    </p>
  );
}

interface Pick {
  id: string;
  name: string;
}

interface ConvertSheetProps {
  open: boolean;
  lead: Lead;
  matchedContact: Pick | null;
  suggestedCompany: Pick | null;
  /** Who will own the deal: the lead's owner, or the person converting an unowned lead. */
  dealOwner: Owner;
  onClose: () => void;
}

type ContactMode = "existing" | "new";
type CompanyMode = "existing" | "new" | "none";

/**
 * Convert to deal: the lead becomes a contact (new, or the one its email already matches), optionally with a
 * company and a deal. The server does it all in one batch, so a half-converted lead can't happen.
 */
export function ConvertSheet({ open, lead, matchedContact, suggestedCompany, dealOwner, onClose }: ConvertSheetProps) {
  const currencies = useCurrencies();
  const profiles = useProfiles();
  const [stages, setStages] = useState<Stage[]>([]);
  const [contactMode, setContactMode] = useState<ContactMode>("new");
  const [contact, setContact] = useState<Pick | null>(null);
  const [companyMode, setCompanyMode] = useState<CompanyMode>("none");
  const [company, setCompany] = useState<Pick | null>(null);
  const [companyName, setCompanyName] = useState("");
  const [withDeal, setWithDeal] = useState(true);
  const [dealName, setDealName] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("");
  const [stageId, setStageId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Sensible starting choices each time the sheet opens: reuse what already exists, else create.
  useEffect(() => {
    if (!open) return;
    void loadStages().then((list) => {
      setStages(list);
      setStageId((id) => id || list[0]?.id || "");
    });
    setContactMode(matchedContact ? "existing" : "new");
    setContact(matchedContact);
    setCompanyMode(suggestedCompany ? "existing" : lead.companyName ? "new" : "none");
    setCompany(suggestedCompany);
    setCompanyName(lead.companyName);
    setWithDeal(true);
    setDealName(lead.companyName || leadName(lead));
    setAmount("");
    setError("");
  }, [open, lead, matchedContact, suggestedCompany]);

  useEffect(() => {
    // The deal starts with the default business profile, so in its default currency.
    const start = newDealCurrency(profiles, currencies);
    if (start && !currency) setCurrency(start);
  }, [currencies, profiles, currency]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (contactMode === "existing" && !contact) return setError("Find the contact to convert into.");
    if (companyMode === "existing" && !company) return setError("Find the company, or pick another option.");
    if (companyMode === "new" && !companyName.trim()) return setError("Give the new company a name.");
    const minor = withDeal ? parseMoney(amount, currency) : 0;
    if (minor === null) return setError(`Enter the amount in ${currency}, like 48000.`);
    if (withDeal && !dealName.trim()) return setError("Give the deal a name.");

    setBusy(true);
    setError("");
    try {
      const result = await api<{ contactId: string; dealId: string | null }>("POST", `/api/leads/${lead.id}/convert`, {
        version: lead.version,
        contact: contactMode === "existing" ? { mode: "existing", id: contact!.id } : { mode: "new" },
        company:
          companyMode === "existing" ? { mode: "existing", id: company!.id } : companyMode === "new" ? { mode: "new", name: companyName.trim() } : { mode: "none" },
        deal: withDeal ? { name: dealName.trim(), amount: minor, currency, stageId } : null,
      });
      announceLeadsChanged();
      navigate(result.dealId ? `/deals/${result.dealId}` : `/contacts/${result.contactId}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const radio = <T extends string>(name: string, value: T, current: T, set: (v: T) => void, label: string) => (
    <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <input type="radio" name={name} checked={current === value} onChange={() => set(value)} />
      {label}
    </label>
  );

  return (
    <Sheet open={open} title="Convert to deal" sub={`${leadName(lead)} becomes a contact. Notes and tasks come along.`} onClose={onClose}>
      <form onSubmit={submit}>
        <fieldset className="dlg-field" style={{ border: 0, padding: 0 }}>
          <legend className="section-title">Contact</legend>
          {radio("contact", "new", contactMode, setContactMode, "New contact from this lead")}
          {radio("contact", "existing", contactMode, setContactMode, "An existing contact")}
          {contactMode === "existing" && <CompanyPicker kind="contacts" value={contact} onChange={setContact} label="Contact" />}
        </fieldset>

        <fieldset className="dlg-field" style={{ border: 0, padding: 0 }}>
          <legend className="section-title">Company</legend>
          {radio("company", "existing", companyMode, setCompanyMode, "An existing company")}
          {companyMode === "existing" && <CompanyPicker value={company} onChange={setCompany} label="Company" />}
          {radio("company", "new", companyMode, setCompanyMode, "New company")}
          {companyMode === "new" && <input aria-label="New company name" value={companyName} onChange={(e) => setCompanyName(e.target.value)} maxLength={200} />}
          {radio("company", "none", companyMode, setCompanyMode, "No company")}
        </fieldset>

        <label style={{ display: "flex", gap: 8, alignItems: "center", margin: "4px 0 12px", fontWeight: 600, fontSize: ".8125rem" }}>
          <input type="checkbox" checked={withDeal} onChange={(e) => setWithDeal(e.target.checked)} />
          Create a deal
        </label>
        {withDeal && (
          <>
            <div className="field-row sheet-rows">
              <label className="dlg-field">
                Deal name
                <input value={dealName} onChange={(e) => setDealName(e.target.value)} maxLength={200} />
              </label>
              <label className="dlg-field">
                Amount
                <input className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
              </label>
              <label className="dlg-field">
                Currency
                <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {(currencies?.enabled ?? [currency]).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="dlg-field">
                Stage
                <select value={stageId} onChange={(e) => setStageId(e.target.value)}>
                  {stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <DealTeamLine owner={dealOwner} team={lead.team} />
          </>
        )}
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            Convert
          </button>
        </div>
      </form>
    </Sheet>
  );
}
