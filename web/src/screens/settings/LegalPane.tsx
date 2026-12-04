import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

interface Legal {
  privacy: string;
  terms: string;
}

/** Admin: replace the default privacy and terms text with your own. Empty keeps the default. */
export function LegalPane() {
  const [text, setText] = useState<Legal | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api<Legal>("GET", "/api/settings/legal").then(setText, (e) => setError(errorMessage(e)));
  }, []);

  if (!text) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  const edit = (patch: Partial<Legal>) => {
    setText({ ...text, ...patch });
    setDirty(true);
    setSaved(false);
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      setText(await api<Legal>("PUT", "/api/settings/legal", text));
      setDirty(false);
      setSaved(true);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <form className="pane" onSubmit={save}>
      <div className="pane-head">
        <h3>Privacy and terms</h3>
        <button className="btn primary" type="submit" disabled={!dirty}>
          Save pages
        </button>
      </div>
      <p>
        Linked under the sign-in form. Until you write your own, each page shows a default that names your company. The defaults are a starting point, not
        legal advice.
      </p>
      <p className="muted" style={{ fontSize: ".8125rem" }}>
        Write in Markdown: <code>## Heading</code>, a blank line between paragraphs, <code>- item</code> for lists, <code>**bold**</code>,{" "}
        <code>[link](https://…)</code>. Leave a page empty to use the default.
      </p>
      {(["privacy", "terms"] as const).map((page) => (
        <label className="dlg-field" key={page}>
          <span style={{ display: "flex", gap: 8 }}>
            <span className="grow">{page === "privacy" ? "Privacy page" : "Terms page"}</span>
            <a href={`/${page}`} target="_blank" rel="noopener" className="muted">
              Open current page
            </a>
          </span>
          <textarea
            value={text[page]}
            onChange={(e) => edit({ [page]: e.target.value })}
            maxLength={20_000}
            rows={10}
            placeholder="Empty: the default text is shown."
          />
        </label>
      ))}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="muted" role="status" style={{ fontSize: ".8125rem" }}>
          Pages saved.
        </p>
      )}
    </form>
  );
}
