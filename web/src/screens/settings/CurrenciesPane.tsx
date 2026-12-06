import { type FormEvent, useCallback, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type CurrencySettings, forgetDealSettings } from "../../lib/deals";
import { DefaultPick, FaintNote, PaneHead, PrimaryAdd, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

// The few currencies offered as rows while off, with the mock's names (M:1837). Any other
// ISO 4217 code comes in through "Add currency" and is named by the browser.
const LIKELY = ["AED", "USD", "EUR", "GBP", "INR", "SAR"];
const MOCK_NAMES: Record<string, string> = {
  AED: "UAE dirham",
  USD: "US dollar",
  EUR: "Euro",
  GBP: "Pound sterling",
  INR: "Indian rupee",
  SAR: "Saudi riyal",
};

const displayNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("en", { type: "currency" }) : null;
const currencyName = (code: string) => MOCK_NAMES[code] ?? displayNames?.of(code) ?? code;

const openDealsText = (n: number | undefined) => (n ? `${n} open ${n === 1 ? "deal" : "deals"}` : "No deals yet");

/** Settings › General › Currencies (Admin): which currencies deals can use, and the default. Each switch saves at once. */
export function CurrenciesPane() {
  const [settings, setSettings] = useState<CurrencySettings | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => setSettings(await api<CurrencySettings>("GET", "/api/settings/currencies")), []);
  const { run, errorNote, setError } = usePaneActions(load);
  useLoadOnOpen(run);

  if (!settings) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  const save = (enabled: string[], defaultCode: string) =>
    run(async () => {
      await api<CurrencySettings>("PUT", "/api/settings/currencies", { enabled, default: defaultCode });
      forgetDealSettings();
    });

  const toggle = (code: string, on: boolean) => {
    // The default is always a choice someone made: turning it off would leave the app to pick another (new deals
    // and everyone's view currency follow it), so the default is changed first, with its own Default pick.
    if (!on && code === settings.default) {
      return setError(settings.enabled.length > 1 ? `${code} is the default. Pick another default first, then turn ${code} off.` : "Keep at least one currency on.");
    }
    const enabled = on ? [...settings.enabled, code] : settings.enabled.filter((c) => c !== code);
    void save(enabled, settings.default);
  };

  // A fixed order, A to Z by code, so a currency is found where the eye expects it. Turning one on or picking a
  // default never moves a row. The mock lists them unsorted; sorted on the owner's request.
  const rows = [...new Set([...LIKELY, ...settings.enabled])].sort();

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="Add currency" onClick={() => setAdding(true)} />
      </PaneHead>
      <p>
        Turn on every currency you sell in. New deals start in the default, and totals show in the default first; anyone can switch the view to another
        currency. Amounts are never converted or added across currencies.
      </p>
      {errorNote}
      <div className="list">
        {rows.map((code) => {
          const on = settings.enabled.includes(code);
          return (
            <div className="item" key={code}>
              <span className="code">{code}</span>
              <span className="grow">
                <b>{currencyName(code)}</b>
                {on && <span>{openDealsText(settings.openDeals[code])}</span>}
              </span>
              {on && <DefaultPick group="default-currency" checked={settings.default === code} onPick={() => void save(settings.enabled, code)} />}
              <input type="checkbox" className="switch" checked={on} aria-label={currencyName(code)} onChange={(e) => toggle(code, e.target.checked)} />
            </div>
          );
        })}
      </div>
      <FaintNote>
        A currency that open deals use can't be turned off until those deals change currency or close. Each person can choose their own view currency in their
        profile.
      </FaintNote>
      <AddCurrencySheet
        open={adding}
        onClose={() => setAdding(false)}
        onAdd={(code) => {
          setAdding(false);
          if (!settings.enabled.includes(code)) toggle(code, true);
        }}
      />
    </div>
  );
}

function AddCurrencySheet({ open, onClose, onAdd }: { open: boolean; onClose: () => void; onAdd: (code: string) => void }) {
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    const normalised = code.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalised)) return setProblem("A currency code is three letters, like NZD.");
    setCode("");
    setProblem("");
    onAdd(normalised);
  }

  return (
    <Sheet open={open} title="Add currency" sub="Its three-letter code, like NZD or JPY. It's turned on straight away." onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Currency code
          <input value={code} maxLength={3} required autoFocus onChange={(e) => setCode(e.target.value)} />
        </label>
        {problem && <p className="err" role="alert">{problem}</p>}
        <SheetActions submitLabel="Add currency" onCancel={onClose} />
      </form>
    </Sheet>
  );
}
