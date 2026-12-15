import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import { useBulk } from "../../components/BulkActions";
import { useListView, useViewControls } from "../../components/ListViews";
import { PeopleAvatars } from "../../components/PeopleAvatars";
import { api } from "../../lib/api";
import { newDealCurrency, useProfiles } from "../../lib/business-profiles";
import { type Deal, type DealAttention, type Stage, useCurrencies } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { dueDay } from "../../lib/format";
import { formatMoney } from "../../lib/money";
import { navigate } from "../../lib/router";
import { canWriteCrm, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { CloseDialog } from "./CloseDialog";
import { DealForm } from "./DealForm";
import { NextStepSheet } from "./NextStepSheet";

/** A column's head: every open deal in the stage, counted and summed per currency, whether loaded or not. */
interface ColumnSummary {
  count: number;
  byCurrency: Record<string, { count: number; amount: number }>;
}

interface BoardColumn extends ColumnSummary {
  /** Where the column's next page starts, or null when every deal in it is loaded. */
  nextCursor: string | null;
}

interface Board {
  stages: Stage[];
  /** The loaded deals: each column's first page, plus whatever Show more added. */
  deals: Deal[];
  columns: Record<string, BoardColumn>;
  /** The filters this board was loaded with, so Show more never mixes pages from two sets of filters. */
  forQuery?: string;
}

const EMPTY_COLUMN: BoardColumn = { count: 0, byCurrency: {}, nextCursor: null };

/** Every column's head added up, for the toolbar's "Open:" line. */
function boardSummary(columns: Record<string, BoardColumn>): ColumnSummary {
  const total: ColumnSummary = { count: 0, byCurrency: {} };
  for (const column of Object.values(columns)) {
    total.count += column.count;
    for (const [code, part] of Object.entries(column.byCurrency)) {
      const into = (total.byCurrency[code] ??= { count: 0, amount: 0 });
      into.count += part.count;
      into.amount += part.amount;
    }
  }
  return total;
}

/** The column heads after `deal` moves from its stage to `toStageId`: its count and amount go with it. */
function moveInColumns(columns: Record<string, BoardColumn>, deal: Deal, toStageId: string): Record<string, BoardColumn> {
  const shift = (column: BoardColumn | undefined, by: 1 | -1): BoardColumn => {
    const base = column ?? EMPTY_COLUMN;
    const part = base.byCurrency[deal.currency] ?? { count: 0, amount: 0 };
    return { ...base, count: base.count + by, byCurrency: { ...base.byCurrency, [deal.currency]: { count: part.count + by, amount: part.amount + by * deal.amount } } };
  };
  return { ...columns, [deal.stage.id]: shift(columns[deal.stage.id], -1), [toStageId]: shift(columns[toStageId], 1) };
}

const ALL = "all";
// A press that moves less than this is a click (open the deal), not a drag.
const DRAG_THRESHOLD_PX = 6;

/**
 * Column and toolbar totals in the view currency, or every currency side by side for "All". Never converted.
 * Counted over every open deal, not only the loaded cards.
 */
function Totals({ summary, view, inline }: { summary: ColumnSummary; view: string; inline?: boolean }) {
  if (summary.count === 0) return <span className="faint">No deals</span>;
  const sep = inline ? ", " : null;
  if (view === ALL) {
    const lines = Object.entries(summary.byCurrency)
      .filter(([, part]) => part.count > 0)
      .map(([code, part]) => formatMoney(part.amount, code));
    return <>{lines.map((line, i) => <Line key={line} sep={i > 0 ? sep : undefined}>{line}</Line>)}</>;
  }
  const mine = summary.byCurrency[view] ?? { count: 0, amount: 0 };
  const others = summary.count - mine.count;
  return (
    <>
      {mine.count ? formatMoney(mine.amount, view) : <span className="faint">No {view} deals</span>}
      {others > 0 && (
        <Line sep={sep}>
          <span className="faint">
            {others} {others === 1 ? "deal" : "deals"} in other currencies
          </span>
        </Line>
      )}
    </>
  );
}

function Line({ sep, children }: { sep?: string | null; children: ReactNode }) {
  if (sep === undefined) return <>{children}</>;
  return (
    <>
      {sep ?? <br />}
      {children}
    </>
  );
}

interface DragState {
  dealId: string;
  card: HTMLElement;
  startX: number;
  startY: number;
  grabX: number;
  grabY: number;
  width: number;
  lifted: HTMLElement | null;
  overStageId: string | null;
}

interface MenuState {
  deal: Deal;
  top: number;
  left: number;
  trigger: HTMLElement;
  /** Set once the menu has been measured and, if it would run off the bottom, moved above its trigger. */
  placed: boolean;
}

/** The column query: the board's filters with this column's stage (a Stage filter already names the same one). */
function withStage(query: string, stageId: string): string {
  const params = new URLSearchParams(query);
  params.set("stage", stageId);
  return params.toString();
}

export function PipelineView({ me }: { me: Me }) {
  // Mine and Everyone became the Owner filter (mock saved-views, frame 6): the board has one way to choose whose deals show.
  const saved = useListView("pipeline");
  const query = saved.query;
  const [view, setView] = useState(me.viewCurrency);
  const board = useLoad(async () => (query === null ? null : { ...(await api<Board>("GET", `/api/deals/board?${query}`)), forQuery: query }), [query]);
  const currencies = useCurrencies();
  // A new deal starts with the default business profile, so in its default currency.
  const profiles = useProfiles();
  const [over, setOver] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [creating, setCreating] = useState<{ stageId?: string } | null>(null);
  const [closing, setClosing] = useState<{ deal: Deal; outcome: "won" | "lost" } | null>(null);
  const [steppingDeal, setSteppingDeal] = useState<Deal | null>(null);
  const [error, setError] = useState("");
  const drag = useRef<DragState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const canWrite = canWriteCrm(me.user);
  // Select mode (mock bulk-actions, frame 7): tick boxes on the cards, and no dragging until Done.
  const [selecting, setSelecting] = useState(false);

  const allStages = board.data?.stages ?? [];
  const controls = useViewControls(saved, me.user, { stages: allStages });
  // A Stage filter shows that stage's column alone.
  const stages = saved.filters.stage ? allStages.filter((s) => s.id === saved.filters.stage) : allStages;
  const deals = board.data?.deals ?? [];
  const columns = board.data?.columns ?? {};
  const bulk = useBulk({ list: "deals", me: me.user, loadedIds: deals.map((d) => d.id), total: null, query, onDone: () => void board.reload(), stages: allStages });
  const ticked = bulk.selection?.picked;
  function finishSelecting() {
    bulk.clear();
    setSelecting(false);
  }
  // Show more answers after a wait: it adds to the board as it is then, and is dropped if the filters changed.
  const latest = useRef({ data: board.data, query });
  latest.current = { data: board.data, query };
  const [loadingStage, setLoadingStage] = useState<string | null>(null);

  async function showMore(stageId: string) {
    const cursor = columns[stageId]?.nextCursor;
    // New filters are loading: this column's cursor belongs to the old board.
    if (!cursor || query === null || board.data?.forQuery !== query) return;
    const askedQuery = query;
    setError("");
    setLoadingStage(stageId);
    try {
      const page = await api<{ deals: Deal[]; nextCursor: string | null }>(
        "GET",
        `/api/deals/board/column?${withStage(askedQuery, stageId)}&cursor=${encodeURIComponent(cursor)}`,
      );
      const now = latest.current;
      // The board reloaded (a close, a failed move, new filters) while this page was on its way: its cursor
      // is gone, and so is the place this page belonged.
      if (!now.data || now.query !== askedQuery || now.data.forQuery !== askedQuery || now.data.columns[stageId]?.nextCursor !== cursor) return;
      // A deal moved into this column since the first load can come again in a later page: keep one card.
      const have = new Set(now.data.deals.map((d) => d.id));
      board.setData({
        ...now.data,
        deals: [...now.data.deals, ...page.deals.filter((d) => !have.has(d.id))],
        columns: { ...now.data.columns, [stageId]: { ...(now.data.columns[stageId] ?? EMPTY_COLUMN), nextCursor: page.nextCursor } },
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingStage(null);
    }
  }

  async function moveDeal(deal: Deal, stageId: string) {
    if (deal.stage.id === stageId || !board.data) return;
    const target = allStages.find((s) => s.id === stageId)!;
    setError("");
    // Show the move at once; the server's answer (or a reload on failure) settles it. The column heads move the
    // deal's count and amount with it.
    const movedColumns = moveInColumns(columns, deal, stageId);
    board.setData({ ...board.data, columns: movedColumns, deals: deals.map((d) => (d.id === deal.id ? { ...d, stage: { ...d.stage, id: stageId, name: target.name } } : d)) });
    try {
      const result = await api<{ deal: Deal }>("POST", `/api/deals/${deal.id}/stage`, { version: deal.version, stageId });
      // Settled on the board as it is now, so pages that Show more added meanwhile stay.
      const now = latest.current.data;
      if (now) board.setData({ ...now, deals: now.deals.map((d) => (d.id === deal.id ? { ...result.deal, nextTask: d.nextTask } : d)) });
    } catch (e) {
      setError(errorMessage(e));
      await board.reload();
    }
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.card[data-id="${deal.id}"]`)?.focus());
  }

  async function changeView(next: string) {
    setView(next);
    // "All" is a way of looking, not a currency; only a real currency becomes the person's view currency.
    if (next !== ALL) await api("PUT", "/api/me/view-currency", { currency: next }).catch(() => undefined);
  }

  // ---------- drag: 1:1 tracking from the grab point, lifted only past the threshold ----------

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>(".card");
    if (!card || target.closest(".more, .next.edit") || event.button !== 0) return;
    // In select mode a card is ticked on click (onBoardClick), so a touch that starts a scroll ticks nothing.
    if (selecting) return;
    const rect = card.getBoundingClientRect();
    drag.current = {
      dealId: card.dataset.id!,
      card,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      width: rect.width,
      lifted: null,
      overStageId: null,
    };
    if (canWrite) card.setPointerCapture(event.pointerId);
  }

  function onBoardClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!selecting) return;
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>(".card");
    // The box ticks through its own change event.
    if (card && !target.closest(".pick")) bulk.selection?.toggle(card.dataset.id!);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || !canWrite) return;
    if (!d.lifted) {
      if (Math.hypot(event.clientX - d.startX, event.clientY - d.startY) < DRAG_THRESHOLD_PX) return;
      const clone = d.card.cloneNode(true) as HTMLElement;
      clone.classList.add("lifted");
      clone.style.width = `${d.width}px`;
      document.body.appendChild(clone);
      d.lifted = clone;
      d.card.classList.add("ghost");
    }
    d.lifted.style.left = `${event.clientX - d.grabX}px`;
    d.lifted.style.top = `${event.clientY - d.grabY}px`;
    const column = document.elementsFromPoint(event.clientX, event.clientY).find((el) => el.classList.contains("col")) as HTMLElement | undefined;
    const stageId = column?.dataset.stage ?? null;
    if (stageId !== d.overStageId) {
      d.overStageId = stageId;
      setOver(stageId);
    }
  }

  function endDrag(cancelled: boolean) {
    const d = drag.current;
    drag.current = null;
    setOver(null);
    if (!d) return;
    if (d.lifted) {
      d.lifted.remove();
      d.card.classList.remove("ghost");
      const deal = deals.find((x) => x.id === d.dealId);
      if (!cancelled && deal && d.overStageId) void moveDeal(deal, d.overStageId);
    } else if (!cancelled) {
      navigate(`/deals/${d.dealId}`);
    }
  }

  // Close the menu on any press outside it, as a native menu does.
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".menu") && !t.closest(".more")) setMenu(null);
    };
    document.addEventListener("pointerdown", onDown);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".menu button:not([aria-disabled])")?.focus());
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menu]);

  function openMenu(deal: Deal, trigger: HTMLElement) {
    const r = trigger.getBoundingClientRect();
    setMenu({ deal, trigger, top: r.bottom + 4, left: Math.max(8, r.right - 190), placed: false });
  }

  // A card low in a long column (or near the bottom of a phone screen) would open its menu below the
  // viewport, where a fixed menu can't be scrolled to. Measure it once and open it upward instead.
  useLayoutEffect(() => {
    if (!menu || menu.placed) return;
    const element = menuRef.current;
    if (!element) return;
    const height = element.getBoundingClientRect().height;
    const margin = 8;
    if (menu.top + height <= window.innerHeight - margin) return setMenu({ ...menu, placed: true });
    const above = menu.trigger.getBoundingClientRect().top - height - 4;
    setMenu({ ...menu, top: Math.max(margin, above), placed: true });
  }, [menu]);

  function closeMenu() {
    menu?.trigger.focus();
    setMenu(null);
  }

  function onMenuKey(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([aria-disabled])")];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(i + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(i - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Escape") closeMenu();
  }

  /**
   * Enter on a focused card opens its Move menu, as in the mock: the keyboard way to do what a drag does.
   * A click still opens the deal. Readers have no menu, so Enter opens the deal for them.
   */
  function onBoardKey(event: React.KeyboardEvent<HTMLDivElement>) {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    if (!card || event.target !== card) return;
    if (selecting) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        bulk.selection?.toggle(card.dataset.id!);
      }
      return;
    }
    if (event.key !== "Enter") return;
    const moreButton = card.querySelector<HTMLButtonElement>(".more");
    if (moreButton) moreButton.click();
    else navigate(`/deals/${card.dataset.id}`);
  }

  const viewOptions = currencies?.enabled ?? [me.viewCurrency];

  return (
    <>
      <div className="toolbar">
        <h2>Pipeline</h2>
        {controls.viewsButton}
        {controls.filterButton}
        <div className="spacer" />
        <span className="muted hide-m num" style={{ fontSize: ".8125rem" }}>
          Open: <Totals summary={boardSummary(columns)} view={view} inline />
        </span>
        <select className="inline" aria-label="Show totals in" value={view} onChange={(e) => void changeView(e.target.value)}>
          {(viewOptions.includes(view) || view === ALL ? viewOptions : [view, ...viewOptions]).map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
          <option value={ALL}>All currencies</option>
        </select>
        {canWrite && (
          <button className="btn" type="button" aria-pressed={selecting} onClick={() => (selecting ? finishSelecting() : setSelecting(true))}>
            {selecting ? "Done" : "Select"}
          </button>
        )}
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setCreating({})} aria-label="New deal">
            <Icon name="plus" />
            <span className="hide-m">New deal</span>
          </button>
        )}
      </div>
      {bulk.line ?? controls.line}
      <div className="content board-wrap">
        {(board.error || error) && (
          <p className="err" role="alert" style={{ margin: "12px 20px 0" }}>
            {error || board.error}
          </p>
        )}
        <div
          className={saved.filters.stage ? "board one-stage" : "board"}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => endDrag(false)}
          onPointerCancel={() => endDrag(true)}
          onKeyDown={onBoardKey}
          onClick={onBoardClick}
        >
          {stages.map((stage) => {
            const list = deals.filter((d) => d.stage.id === stage.id);
            const column = columns[stage.id] ?? EMPTY_COLUMN;
            return (
              <section key={stage.id} className={over === stage.id ? "col over" : "col"} data-stage={stage.id} aria-label={stage.name}>
                <div className="col-head">
                  <h4>
                    {stage.name} <span>{column.count}</span>
                  </h4>
                  <div className="totals num">
                    <Totals summary={column} view={view} />
                  </div>
                </div>
                {list.map((deal) => (
                  <DealCard
                    key={deal.id}
                    deal={deal}
                    canWrite={canWrite}
                    onMenu={openMenu}
                    onNextStep={setSteppingDeal}
                    tick={selecting && ticked ? { ticked: ticked.has(deal.id), toggle: () => bulk.selection?.toggle(deal.id) } : null}
                  />
                ))}
                {column.nextCursor && (
                  <button className="btn show-more" type="button" onClick={() => void showMore(stage.id)} disabled={loadingStage === stage.id}>
                    Show more
                  </button>
                )}
                {canWrite && list.length === 0 && (
                  <button type="button" className="add-here" onClick={() => setCreating({ stageId: stage.id })}>
                    Add a deal
                  </button>
                )}
              </section>
            );
          })}
        </div>
      </div>

      {/* In a portal: a fixed-position menu inside the app's layout would be placed relative to any ancestor
          with a transform or backdrop filter (the mobile layout has some), not to the viewport. */}
      {menu &&
        createPortal(
        <div ref={menuRef} className="menu" role="menu" aria-label={`Move ${menu.deal.name}`} style={{ top: menu.top, left: menu.left }} onKeyDown={onMenuKey}>
          <div className="label">Move to</div>
          {stages.map((s) => (
            <button
              key={s.id}
              type="button"
              role="menuitem"
              aria-disabled={s.id === menu.deal.stage.id || undefined}
              onClick={() => {
                setMenu(null);
                void moveDeal(menu.deal, s.id);
              }}
            >
              {s.name}
            </button>
          ))}
          <div className="label">Close</div>
          {(["won", "lost"] as const).map((outcome) => (
            <button
              key={outcome}
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                setClosing({ deal: menu.deal, outcome });
              }}
            >
              {outcome === "won" ? "Mark won" : "Mark lost"}
            </button>
          ))}
        </div>,
          document.body,
        )}
      {controls.sheets}
      {bulk.sheets}
      <DealForm
        open={creating !== null}
        stages={stages}
        initialStageId={creating?.stageId}
        defaultCurrency={newDealCurrency(profiles, currencies) ?? currencies?.default ?? me.currencies.default}
        onClose={() => setCreating(null)}
        onSaved={(deal) => {
          setCreating(null);
          navigate(`/deals/${deal.id}`);
        }}
      />
      {steppingDeal && (
        <NextStepSheet
          deal={steppingDeal}
          onClose={() => setSteppingDeal(null)}
          onSaved={() => {
            setSteppingDeal(null);
            void board.reload();
          }}
        />
      )}
      {closing && (
        <CloseDialog
          deal={closing.deal}
          outcome={closing.outcome}
          pocLive={false}
          onClose={() => setClosing(null)}
          onClosed={() => {
            setClosing(null);
            void board.reload();
          }}
        />
      )}
    </>
  );
}

/** The card's left edge: red for an overdue task, amber for no next step or a long stay. A passed close date has none. */
const EDGE_COLOR: Partial<Record<DealAttention, string>> = { task_overdue: "var(--bad)", stalled: "var(--warn)" };

interface CardTick {
  ticked: boolean;
  toggle: () => void;
}

function DealCard({ deal, canWrite, onMenu, onNextStep, tick }: { deal: Deal; canWrite: boolean; onMenu: (deal: Deal, trigger: HTMLElement) => void; onNextStep: (deal: Deal) => void; tick: CardTick | null }) {
  const edge = deal.attention ? EDGE_COLOR[deal.attention] : undefined;
  const className = ["card", edge ? "edge" : "", tick?.ticked ? "ticked" : ""].filter(Boolean).join(" ");
  return (
    <article className={className} style={edge ? ({ "--c": edge } as CSSProperties) : undefined} data-id={deal.id} tabIndex={0} aria-label={deal.name}>
      {tick && (
        <label className="pick">
          <input type="checkbox" aria-label={`Select ${deal.name}`} checked={tick.ticked} onChange={tick.toggle} />
        </label>
      )}
      {canWrite && !tick && (
        <button className="more" type="button" aria-label={`Move ${deal.name}`} aria-haspopup="menu" onClick={(e) => onMenu(deal, e.currentTarget)}>
          <Icon name="dots" />
        </button>
      )}
      <span className="t">{deal.name}</span>
      {/* The mock gives every card a company line; a deal without one says so quietly. */}
      {deal.company ? <span className="co">{deal.company.name}</span> : <span className="co faint">No company</span>}
      <CardNextStep deal={deal} onEdit={canWrite && !tick && deal.outcome === "open" && !deal.archivedAt ? () => onNextStep(deal) : null} />
      <div className="row2">
        <span className="money num">{formatMoney(deal.amount, deal.currency)}</span>
        <span style={{ flex: 1 }} />
        <PeopleAvatars owner={deal.owner} team={deal.team} />
      </div>
    </article>
  );
}

/**
 * The card's next-step line: the soonest open task, else the deal's next-step text, else a warning. On a deal the
 * person can work, the line is a button that opens the Next step sheet (mock user-asks, frames 3 and 4).
 */
function CardNextStep({ deal, onEdit }: { deal: Deal; onEdit: (() => void) | null }) {
  const next = deal.nextTask;
  const late = next?.dueAt ? Date.parse(next.dueAt) < Date.now() : false;
  // "Fleet demo, Thu 17 Dec", as the mocks write a card's step.
  const text = next ? `${next.subject}${next.dueAt ? `, ${dueDay(next.dueAt)}` : ""}` : deal.nextStep || "No next step";
  const stale = late || (!next && !deal.nextStep);
  const icon = !next && !deal.nextStep ? "alert" : "calendar";
  const className = ["next", stale ? "stale" : ""].filter(Boolean).join(" ");
  if (!onEdit) {
    return (
      <div className={className}>
        <Icon name={icon} />
        {text}
      </div>
    );
  }
  return (
    <button className={`${className} edit`} type="button" aria-label={next || deal.nextStep ? `Change next step: ${text}` : "Add a next step"} onClick={onEdit}>
      <Icon name={icon} />
      {text}
    </button>
  );
}
