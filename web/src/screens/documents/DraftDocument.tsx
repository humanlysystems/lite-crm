import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { SaveStatus, type SaveTracker, type useSaveState } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type Stage, loadStages } from "../../lib/deals";
import { usePeople } from "../../lib/directory";
import {
  type DocTemplate,
  type DocumentDetail,
  type DocumentOptions,
  MERGE_FIELDS,
  type OrderMode,
  type RouteDraftRow,
  SUBJECT_WORD,
  documentStatusClass,
  documentStatusLabel,
  joinNames,
  routeRowName,
  stepMode,
  subjectPath,
} from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { Link, navigate } from "../../lib/router";
import { type Me, hasAnyRole } from "../../lib/types";
import { DocumentPaper } from "./DocumentPaper";
import { RouteEditor } from "./RouteEditor";

// A draft on the Send document page (mock v-doc, renderDoc/renderDocSide ~1559-1636 at stage 0): Edit or
// Preview in the toolbar, the paper or the text editor on the desk, and the route, options and what happens
// once everyone has signed in the side panel. There is no Save button in the mock, so every change saves
// itself a moment later; Preview, Send and a template switch save first.

interface DraftFields {
  title: string;
  body: string;
  route: RouteDraftRow[];
  options: DocumentOptions;
}

const SAVE_DELAY_MS = 600;
const DEFAULT_REMIND_DAYS = 3;

const fieldsOf = (detail: DocumentDetail): DraftFields => ({
  title: detail.document.title,
  body: detail.document.body,
  route: detail.document.route,
  options: detail.document.options,
});

/**
 * Saves the draft a moment after the last change, one request at a time, always against the newest version.
 * `flush` saves anything pending now and resolves once the server has it. It rejects when that save fails, so
 * Send, Preview and a template switch stop instead of going on with the older saved copy; the error is shown
 * through `onError` either way.
 */
function useDraftAutosave(
  detail: DocumentDetail,
  fields: DraftFields,
  onSaved: (next: DocumentDetail) => void,
  onError: (message: string) => void,
  track: SaveTracker["track"],
) {
  const version = useRef(detail.document.version);
  const savedJson = useRef(JSON.stringify(fieldsOf(detail)));
  const queue = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(fields);
  latest.current = fields;

  const flush = (): Promise<void> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const save = queue.current.then(async () => {
      const json = JSON.stringify(latest.current);
      if (json === savedJson.current) return;
      try {
        // Saving… then Saved in the toolbar; a failure shows through onError, as before.
        const next = await track(api<DocumentDetail>("PUT", `/api/documents/${detail.document.id}`, { version: version.current, ...latest.current }));
        version.current = next.document.version;
        savedJson.current = json;
        onSaved(next);
      } catch (e) {
        onError(errorMessage(e));
        throw e;
      }
    });
    // The queue itself carries on after a failure, so the next change still saves.
    queue.current = save.catch(() => undefined);
    return save;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-arm the timer whenever the fields change.
  useEffect(() => {
    if (JSON.stringify(fields) === savedJson.current) return;
    if (timer.current) clearTimeout(timer.current);
    // A background save's failure is already shown through onError.
    timer.current = setTimeout(() => void flush().catch(() => undefined), SAVE_DELAY_MS);
  }, [fields]);

  return { flush, version };
}

/**
 * The red notice for fields Send can't fill: unknown names (mock copy), or known ones the record leaves empty. A
 * deal's price table can't be typed in, so its line sends the sender to the deal instead (mock quotes, frame 3).
 */
function MissingNotice({ missing, subjectWord, dealPath, dealHasProducts }: { missing: string[]; subjectWord: string; dealPath: string | null; dealHasProducts: boolean }) {
  if (missing.length === 0) return null;
  const unknown = missing.filter((m) => !(MERGE_FIELDS as readonly string[]).includes(m));
  const productsField = dealPath !== null && missing.includes("deal.products");
  const noProducts = productsField && !dealHasProducts;
  // App-only: the mock has no template with the table inside a sentence.
  const misplaced = productsField && dealHasProducts;
  const empty = missing.filter((m) => (MERGE_FIELDS as readonly string[]).includes(m) && !(productsField && m === "deal.products"));
  const braces = (names: string[]) => names.map((m) => `{{${m}}}`).join(", ");
  return (
    <div className="notice" role="alert" style={{ background: "color-mix(in srgb,var(--bad) 10%,transparent)" }}>
      <Icon name="alert" />
      <div>
        {unknown.length > 0 && <div>{unknown.length === 1 ? `${braces(unknown)} isn't a known field. Fix it before sending.` : `${braces(unknown)} aren't known fields. Fix them before sending.`}</div>}
        {/* App-only: the mock has no record with an empty field. */}
        {empty.length > 0 && <div>{`${braces(empty)} ${empty.length === 1 ? "is" : "are"} empty on this ${subjectWord}. Type the text in, or fill it on the ${subjectWord} first.`}</div>}
        {misplaced && <div>{"{{deal.products}} is a table: put it on a line of its own."}</div>}
        {noProducts && (
          <div>
            {"{{deal.products}} is empty: this deal has no products. "}
            <Link to={dealPath}>Add them on the deal</Link>, then come back to send.
          </div>
        )}
      </div>
    </div>
  );
}

/** The first step's people, for the Send sheet's "It goes first to …". */
function firstStepNames(route: RouteDraftRow[]): string {
  const acting = route.filter((r) => r.role !== "copy");
  const first = Math.min(...acting.map((r) => r.step));
  return joinNames(acting.filter((r) => r.step === first).map(routeRowName));
}

interface DraftDocumentProps {
  me: Me;
  detail: DocumentDetail;
  onChange: (next: DocumentDetail) => void;
  /**
   * The page's Saving…/Saved. Owned by DocumentPage, not this editor: a template switch remounts the editor, and
   * the switch's own Saved must still show once the new draft is on screen.
   */
  saveState: ReturnType<typeof useSaveState>;
}

export function DraftDocument({ me, detail, onChange, saveState }: DraftDocumentProps) {
  const doc = detail.document;
  const subjectWord = SUBJECT_WORD[doc.subject.type];
  const people = usePeople();
  const [fields, setFields] = useState<DraftFields>(() => fieldsOf(detail));
  const [orderMode, setOrderMode] = useState<OrderMode>(() => stepMode(doc.route));
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [dialog, setDialog] = useState<null | "send" | "delete">(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [templates, setTemplates] = useState<DocTemplate[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  // The stage shown in "Move the deal to" while the box is unticked, so ticking it uses what's shown.
  const [stagePick, setStagePick] = useState<string>("");
  const autosave = useDraftAutosave(detail, fields, onChange, setError, saveState.track);
  const editsTemplates = hasAnyRole(me.user, "admin", "manager");

  useEffect(() => {
    void api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates").then((r) => setTemplates(r.templates), () => setTemplates([]));
    if (doc.subject.type === "deal") void loadStages().then(setStages, () => setStages([]));
  }, [doc.subject.type]);

  const template = templates.find((t) => t.id === detail.templateId) ?? null;
  const set = (patch: Partial<DraftFields>) => {
    setError("");
    setFields((f) => ({ ...f, ...patch }));
  };
  const setOptions = (patch: Partial<DocumentOptions>) => set({ options: { ...fields.options, ...patch } });
  const setOnComplete = (patch: DocumentOptions["onComplete"]) => setOptions({ onComplete: { ...fields.options.onComplete, ...patch } });

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const switchTemplate = (templateId: string) =>
    run(async () => {
      await autosave.flush();
      // A saved change like any other draft edit: Saving… then Saved in the toolbar.
      onChange(await saveState.track(api<DocumentDetail>("POST", `/api/documents/${doc.id}/template`, { version: autosave.version.current, templateId })));
    });
  const send = () =>
    run(async () => {
      await autosave.flush();
      onChange(await api<DocumentDetail>("POST", `/api/documents/${doc.id}/send`, { version: autosave.version.current }));
    });
  const remove = () =>
    run(async () => {
      await api("DELETE", `/api/documents/${doc.id}`);
      navigate(subjectPath(doc));
    });

  const ourSignerIndex = fields.route.findIndex((r) => r.role === "sign" && r.userId !== null);
  const ourSigner = ourSignerIndex >= 0 ? fields.route[ourSignerIndex]! : null;
  const remindDays = fields.options.remindEveryDays > 0 ? fields.options.remindEveryDays : template?.options.remindEveryDays || DEFAULT_REMIND_DAYS;
  const stageChoice = fields.options.onComplete.stageId ?? null;
  const pickedStage = stageChoice ?? (stagePick || stages[0]?.id || "");

  return (
    <>
      <div className="toolbar">
        <Link to={subjectPath(doc)} className="btn quiet">
          {subjectWord.charAt(0).toUpperCase() + subjectWord.slice(1)}
        </Link>
        <h2 className="hide-m">Send document</h2>
        <span className={documentStatusClass(doc.status)}>{documentStatusLabel(doc.status, doc.phase)}</span>
        <div className="spacer" />
        <SaveStatus state={saveState.state} />
        <div className="seg hide-m" role="group" aria-label="Mode">
          <button type="button" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>
            Edit
          </button>
          <button type="button" aria-pressed={mode === "preview"} onClick={() => void autosave.flush().then(() => setMode("preview"), () => undefined)}>
            Preview
          </button>
        </div>
        <button className="btn primary" type="button" disabled={doc.missing.length > 0 || busy} onClick={() => void autosave.flush().then(() => setDialog("send"), () => undefined)}>
          Send for signing
        </button>
      </div>
      <div className="content">
        <div className="docview">
          <div className="desk">
            {mode === "edit" ? (
              <>
                <textarea className="editor" aria-label="Document text" spellCheck value={fields.body} onChange={(e) => set({ body: e.target.value })} onBlur={() => void autosave.flush().catch(() => undefined)} />
                <p className="faint" style={{ maxWidth: 720, margin: "10px auto 0", fontSize: ".75rem" }}>
                  {`Fields in {{double braces}} are filled from the ${subjectWord}. This edit changes only this copy, not the template.`}
                </p>
              </>
            ) : (
              <DocumentPaper
                bodyHtml={detail.bodyHtml}
                final={false}
                watermark={`Preview. Highlighted text comes from the ${subjectWord}.`}
                columns={fields.route
                  .map((r, i) => ({ r, i }))
                  .filter(({ r }) => r.role === "sign")
                  .map(({ r, i }) => ({
                    key: String(i),
                    name: routeRowName(r),
                    jobTitle: detail.signerTitles[r.email.toLowerCase()] ?? "",
                    ours: r.userId !== null,
                    typedName: null,
                    signedAt: null,
                  }))}
                sealImage={null}
              />
            )}
          </div>
          <aside className="side" aria-label="Sending">
            <label className="dlg-field" style={{ marginBottom: 18 }}>
              Template
              <select className="inline" style={{ height: 32, width: "100%" }} value={detail.templateId ?? ""} disabled={busy} onChange={(e) => void switchTemplate(e.target.value)}>
                {!template && <option value={detail.templateId ?? ""}>{doc.typeLabel || "This copy"}</option>}
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {`${t.name} (v${t.version})`}
                  </option>
                ))}
              </select>
            </label>
            {/* Mock departure: the mock has no title field; the app keeps the copy's editable title here. */}
            <label className="dlg-field" style={{ marginBottom: 18 }}>
              Title
              <input value={fields.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
            </label>
            {detail.returned && <StopNotice verb="Returned" stop={detail.returned} />}
            {detail.declined && <StopNotice verb="Declined" stop={detail.declined} />}
            <MissingNotice missing={doc.missing} subjectWord={subjectWord} dealPath={doc.subject.type === "deal" ? subjectPath(doc) : null} dealHasProducts={detail.dealHasProducts} />
            {error && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            <p className="section-title">Who gets it, in what order</p>
            <RouteEditor
              route={fields.route}
              orderMode={orderMode}
              meId={me.user.id}
              people={people}
              sealSignerIndex={fields.options.needsSeal && ourSignerIndex >= 0 ? ourSignerIndex : null}
              workspaceName={me.company.name}
              onChange={(route, nextMode) => {
                setOrderMode(nextMode);
                set({ route });
              }}
            />
            {ourSigner && (
              <label className="check">
                {/* The seal is the template's rule: only its editors (Admin, Manager) change it per copy; the server enforces it too. */}
                <input type="checkbox" checked={fields.options.needsSeal} disabled={!editsTemplates} onChange={(e) => setOptions({ needsSeal: e.target.checked })} /> Apply company seal when {routeRowName(ourSigner)} signs
                {template?.options.needsSeal && <span className="faint">&nbsp;template needs it</span>}
              </label>
            )}
            <label className="check" style={{ marginBottom: 18 }}>
              <input type="checkbox" checked={fields.options.remindEveryDays > 0} onChange={(e) => setOptions({ remindEveryDays: e.target.checked ? remindDays : 0 })} /> Remind every {remindDays} days. Link
              expires in 30 days.
            </label>
            <p className="section-title">When everyone has signed</p>
            <div className="box">
              <label className="check">
                <input type="checkbox" checked disabled /> Email the signed PDF and certificate to everyone above
              </label>
              <label className="check" style={doc.subject.type === "deal" ? undefined : { margin: 0 }}>
                <input type="checkbox" checked disabled /> Save it on this {subjectWord}
              </label>
              {/* Completion moves, tasks and invoices only apply to deals (src/documents/flow.ts runOnComplete). */}
              {doc.subject.type === "deal" && (
                <>
                  <label className="check">
                    <input type="checkbox" checked={stageChoice !== null} disabled={stages.length === 0} onChange={(e) => setOnComplete({ stageId: e.target.checked ? pickedStage || null : null })} /> Move the deal to
                    <select
                      className="inline"
                      style={{ marginLeft: 4 }}
                      aria-label="Stage after signing"
                      value={pickedStage}
                      onChange={(e) => {
                        setStagePick(e.target.value);
                        if (stageChoice !== null) setOnComplete({ stageId: e.target.value });
                      }}
                    >
                      {stages.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {detail.completionTask && (
                    <label className="check">
                      <input type="checkbox" checked={fields.options.onComplete.createTask === true} onChange={(e) => setOnComplete({ createTask: e.target.checked })} /> Create a task for{" "}
                      {detail.completionTask.owner}: {detail.completionTask.subject}
                    </label>
                  )}
                  <label className="check" style={{ margin: 0 }}>
                    <input type="checkbox" checked={fields.options.onComplete.offerInvoice === true} onChange={(e) => setOnComplete({ offerInvoice: e.target.checked })} /> Show Create invoice on the deal
                  </label>
                </>
              )}
            </div>
            {/* App-only: a draft that was never sent can be deleted. */}
            <button className="btn quiet" type="button" style={{ color: "var(--bad)" }} onClick={() => setDialog("delete")}>
              Delete draft
            </button>
          </aside>
        </div>
      </div>

      <Sheet open={dialog === "send"} title="Send for signing?" sub={`${fields.title}, from ${subjectWord} ${doc.subject.name ?? ""}.`} onClose={() => setDialog(null)}>
        <p style={{ margin: "0 0 14px", fontSize: ".8125rem" }}>
          It goes first to <b>{firstStepNames(fields.route)}</b>. The text is locked once sent; changing it later starts the route again.
        </p>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void send()}>
            Send
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "delete"} title="Delete this draft?" onClose={() => setDialog(null)}>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn danger" type="button" disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
        </div>
      </Sheet>
    </>
  );
}

/** Why the last round stopped: who returned or declined it, and their note. */
function StopNotice({ verb, stop }: { verb: "Returned" | "Declined"; stop: { by: string; note: string } }) {
  return (
    <div className="notice">
      <Icon name="alert" />
      <div>
        <b>
          {verb} by {stop.by}
        </b>
        {stop.note && (
          <>
            <br />“{stop.note}”
          </>
        )}
      </div>
    </div>
  );
}
