import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { type CurrencySettings, forgetDealSettings } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";

// Offered without typing. Any other ISO 4217 code can be added by hand below the list.
const COMMON = ["USD", "EUR", "GBP", "AED", "SAR", "INR", "JPY", "CNY", "AUD", "CAD", "SGD", "CHF", "QAR", "KWD", "BHD", "OMR", "ZAR", "BRL"];

const displayNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(undefined, { type: "currency" }) : null;
const currencyName = (code: string) => displayNames?.of(code) ?? code;

const openDealsText = (n: number | undefined) => (n ? `${n} open ${n === 1 ? "deal" : "deals"}` : "No open deals");

/** Admin: which currencies deals can use, and the default. Each switch saves at once, like the mock. */
export function CurrenciesPane() {
  const [settings, setSettings] = useState<CurrencySettings | null>(null);
  const [extra, setExtra] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<CurrencySettings>("GET", "/api/settings/currencies").then(setSettings, (e) => setError(errorMessage(e)));
  }, []);

  async function save(enabled: string[], defaultCode: string) {
    setError("");
    try {
      setSettings(await api<CurrencySettings>("PUT", "/api/settings/currencies", { enabled, default: defaultCode }));
      forgetDealSettings();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (!settings) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  const toggle = (code: string, on: boolean) => {
    const enabled = on ? [...settings.enabled, code] : settings.enabled.filter((c) => c !== code);
    if (enabled.length === 0) return setError("Keep at least one currency on.");
    void save(enabled, enabled.includes(settings.default) ? settings.default : enabled[0]!);
  };

  function addCode(event: FormEvent) {
    event.preventDefault();
    const code = extra.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return setError("A currency code is three letters, like NZD.");
    setExtra("");
    if (!settings!.enabled.includes(code)) toggle(code, true);
  }

  // Enabled first (default on top), then the common ones that are off.
  const rows = [settings.default, ...settings.enabled.filter((c) => c !== settings.default), ...COMMON.filter((c) => !settings.enabled.includes(c))];

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Currencies</h3>
      </div>
      <p>
        Turn on every currency you sell in. New deals start in the default, and totals show in the default first; anyone can switch the view to another
        currency. Amounts are never converted or added across currencies.
      </p>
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
              {on && (
                <label className="pill defpick">
                  <input type="radio" name="default-currency" checked={settings.default === code} onChange={() => void save(settings.enabled, code)} />
                  Default
                </label>
              )}
              <input type="checkbox" className="switch" checked={on} aria-label={currencyName(code)} onChange={(e) => toggle(code, e.target.checked)} />
            </div>
          );
        })}
      </div>
      <form onSubmit={addCode} style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <input
          aria-label="Another currency code"
          placeholder="Another code, like NZD"
          value={extra}
          maxLength={3}
          onChange={(e) => setExtra(e.target.value)}
          style={{ height: 30, border: "1px solid var(--line-strong)", borderRadius: 6, padding: "0 10px", width: 200 }}
        />
        <button className="btn" type="submit">
          Turn on
        </button>
      </form>
      {error && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
      <p className="faint" style={{ fontSize: ".78rem", marginTop: 10 }}>
        A currency that open deals use can't be turned off until those deals change currency or close. Each person can choose their own view currency in
        their profile.
      </p>
    </div>
  );
}
