import Link from "next/link";
import StatusPill from "@/components/StatusPill";
import {
  approvedNotBilled,
  findDuplicateBills,
  labourDue,
  oldestUnpaidDate,
  unbilledPurchases,
} from "@/lib/summary";
import { getDict } from "@/lib/i18n";
import { daysBetween, formatDate, formatINR, formatMonth, istDaysSince } from "@/lib/format";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

// Home answers two questions and nothing else: what am I owed, and what
// should I do about it. Every number here is either money waiting to come
// in, or a bill that needs an action — never a statistic for its own sake.

interface HomeDoc {
  id: string;
  type: "estimate" | "invoice";
  serial_no: string;
  doc_date: string;
  client_id: string | null;
  site_job: string;
  status: string;
  total: number;
  amount_received: number;
  linked_estimate_id: string | null;
  created_at: string;
  clients?: { name: string } | null;
}


const balanceOf = (d: HomeDoc) => Number(d.total) - Number(d.amount_received);

/** Past this, the wait is worth pointing at rather than just stating. */
const CHASE_DAYS = 14;

/**
 * A reminder this recent means he has already done the thing the amber
 * was asking for — the wait stops shouting until it goes stale again.
 */
const REMINDED_RECENTLY = 7;

/** A shop run older than this with no bill is worth pointing at. */
const BILL_NUDGE_DAYS = 7;

export default async function HomePage({
  searchParams,
}: {
  searchParams: { q?: string; type?: string; show?: string; saved?: string; all?: string };
}) {
  const t = getDict();
  const supabase = supabaseServer();
  const q = (searchParams.q ?? "").trim();
  const type =
    searchParams.type === "estimate" || searchParams.type === "invoice" ? searchParams.type : "";
  const show = ["unpaid", "duplicates", "unbilled"].includes(searchParams.show ?? "")
    ? searchParams.show!
    : "";

  // One pass over his bills feeds the money, the attention list and the
  // filtered views. Search is the exception — it runs in the database so
  // it can reach bills older than this window.
  //
  // The year's spend used to be read here too, for a Profit figure in the
  // hero. It is on /summary now, and Home is two round-trips to Singapore
  // lighter for it.
  const { data: allRaw } = await supabase
    .from("documents")
    .select(
      "id, type, serial_no, doc_date, client_id, site_job, status, total, amount_received, linked_estimate_id, created_at, clients(name)"
    )
    .order("doc_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1000);

  const [{ data: clientRows }, { data: labourRows }, { data: spendRows }] = await Promise.all([
    supabase.from("clients").select("id, name, last_reminded_at").order("name"),
    // What has to leave his pocket on Saturday. Money out belongs beside
    // money in on the screen he opens first.
    supabase.from("worker_entries").select("worker_id, kind, amount"),
    // Shop runs tagged to a customer that no bill has claimed. Only the
    // sum per customer is wanted here — the picker on the bill form is
    // where the individual lines belong.
    supabase
      .from("expenses")
      .select("client_id, amount, date")
      .not("client_id", "is", null)
      .is("billed_document_id", null),
  ]);
  const owedToLabour = labourDue(labourRows ?? []);

  const spendByClient = new Map<string, { date: string; amount: number }[]>();
  for (const e of spendRows ?? []) {
    if (!e.client_id) continue;
    const list = spendByClient.get(e.client_id) ?? [];
    list.push({ date: e.date, amount: Number(e.amount) });
    spendByClient.set(e.client_id, list);
  }

  const all = (allRaw ?? []) as unknown as HomeDoc[];
  const invoices = all.filter((d) => d.type === "invoice");

  // ---- what he is owed, across every year ----
  const unpaid = invoices
    .filter((d) => balanceOf(d) > 0.005)
    .sort((a, b) => a.doc_date.localeCompare(b.doc_date)); // oldest first — chase those
  const outstanding = unpaid.reduce((s, d) => s + balanceOf(d), 0);
  const oldestDays = unpaid.length > 0 ? daysBetween(unpaid[0].doc_date) : 0;

  // ---- the same bill twice ----
  // One line, not a card: he asked for the attention stack off Home and
  // was right, so this earns its place by being almost nothing when there
  // is something to say, and nothing at all when there is not.
  const duplicates = findDuplicateBills(all);

  // ---- agreed, done, never billed ----
  // An estimate is not money owed, so an approved one reaches none of the
  // figures above and used to sit there in silence. This is the one case
  // where the app knows the job was agreed and can see no bill for it.
  const unbilled = approvedNotBilled(all);
  const unbilledTotal = unbilled.reduce((s, d) => s + Number(d.total), 0);

  // ---- the list underneath ----
  let docs: HomeDoc[];
  if (show) {
    docs =
      show === "unpaid"
        ? unpaid
        : show === "duplicates"
          ? duplicates
          : show === "unbilled"
            ? unbilled
            : [];
  } else if (q) {
    // Straight to the database, so a bill from three years ago is findable.
    const safe = q.replace(/[,()*\\%]/g, " ").trim();
    let query = supabase
      .from("documents")
      .select("id, type, serial_no, doc_date, client_id, site_job, status, total, amount_received, linked_estimate_id, created_at, clients(name)")
      .order("doc_date", { ascending: false })
      .limit(200);
    if (type) query = query.eq("type", type);
    if (safe) {
      const { data: matched } = await supabase.from("clients").select("id").ilike("name", `%${safe}%`);
      const ids = (matched ?? []).map((c) => c.id);
      const parts = [`serial_no.ilike.*${safe}*`, `site_job.ilike.*${safe}*`];
      if (ids.length > 0) parts.push(`client_id.in.(${ids.join(",")})`);
      query = query.or(parts.join(","));
    }
    const { data } = await query;
    docs = (data ?? []) as unknown as HomeDoc[];
  } else {
    docs = (type ? all.filter((d) => d.type === type) : all).slice(0, 200);
  }

  // Grouped by month, so the list reads as a record rather than a stream.
  const months: { key: string; docs: HomeDoc[]; billed: number }[] = [];
  for (const d of docs) {
    const key = d.doc_date.slice(0, 7);
    let g = months.find((m) => m.key === key);
    if (!g) {
      g = { key, docs: [], billed: 0 };
      months.push(g);
    }
    g.docs.push(d);
    if (d.type === "invoice") g.billed += Number(d.total);
  }

  const filters = [
    { label: t.all, value: "" },
    { label: t.estimates, value: "estimate" },
    { label: t.invoices, value: "invoice" },
  ];

  // ---- where each client stands ----
  // This is what he opens the app to see: the names, and against each one
  // whether he is waiting on paper, waiting on money, or square.
  type ClientState = {
    id: string;
    name: string;
    outstanding: number;
    bills: number;
    last: string;
    status: string | null;
    /** Days since the oldest bill he is still owed on. 0 when none. */
    waiting: number;
    /**
     * What he has bought for this customer that no bill has claimed.
     *
     * For a customer with no bill at all, every tagged purchase — Dinesh
     * had ₹11,153 and 32 shop runs over four weeks against not one bill.
     * For one already billed, only what was bought after the latest
     * invoice and since purchases started carrying a link (see
     * `unbilledPurchases`); by December that was ₹64,000 across his
     * customers, most of it on people he had billed once and stopped.
     */
    spentUnbilled: number;
    /** True when the customer has bills, so the words say "since last bill". */
    sinceBill: boolean;
    /** Days since the oldest of those purchases. */
    spentDays: number;
    /** Calendar days since he last sent a reminder; null if never. */
    remindedDays: number | null;
  };
  const byClient = new Map<
    string,
    {
      outstanding: number;
      bills: number;
      last: string;
      draft: boolean;
      part: boolean;
      invoices: number;
      docs: HomeDoc[];
    }
  >();
  for (const d of all) {
    if (!d.client_id) continue;
    const c = byClient.get(d.client_id) ?? {
      outstanding: 0,
      bills: 0,
      last: "",
      draft: false,
      part: false,
      invoices: 0,
      docs: [],
    };
    c.docs.push(d);
    c.bills += 1;
    if (d.doc_date > c.last) c.last = d.doc_date;
    if (d.type === "invoice") {
      c.invoices += 1;
      const owed = balanceOf(d);
      c.outstanding += owed;
      if (owed > 0.005 && d.status === "draft") c.draft = true;
      if (owed > 0.005 && Number(d.amount_received) > 0) c.part = true;
    }
    byClient.set(d.client_id, c);
  }

  const clientStates: ClientState[] = (clientRows ?? []).map((c) => {
    const x = byClient.get(c.id);
    let status: string | null = null;
    if (x && x.invoices > 0) {
      if (x.outstanding <= 0.005) status = "paid";
      else if (x.part) status = "partly_paid";
      // An unsent draft is money he cannot chase yet — that is the more
      // useful thing to say than "unpaid".
      else if (x.draft) status = "draft";
      else status = "sent";
    }
    return {
      id: c.id,
      name: c.name,
      outstanding: x?.outstanding ?? 0,
      bills: x?.bills ?? 0,
      last: x?.last ?? "",
      status,
      waiting: (() => {
        const from = x ? oldestUnpaidDate(x.docs) : null;
        return from ? daysBetween(from) : 0;
      })(),
      ...(() => {
        const u = unbilledPurchases(spendByClient.get(c.id) ?? [], x?.docs ?? []);
        return {
          spentUnbilled: u.total,
          sinceBill: u.sinceBill,
          spentDays: u.oldest ? daysBetween(u.oldest) : 0,
        };
      })(),
      remindedDays: c.last_reminded_at ? istDaysSince(c.last_reminded_at) : null,
    };
  });
  clientStates.sort((a, b) => {
    if (a.outstanding !== b.outstanding) return b.outstanding - a.outstanding; // who owes, first
    // Then money he has laid out and never billed for. Below everyone who
    // owes him — that is still the first question — but above the settled
    // ones, where it would otherwise sink to the foot of the list unread.
    if (a.spentUnbilled !== b.spentUnbilled) return b.spentUnbilled - a.spentUnbilled;
    if (a.last !== b.last) return b.last.localeCompare(a.last);
    return a.name.localeCompare(b.name);
  });

  // ---- the ones that need something, and the rest ----
  // Fifteen of his twenty-seven customers are square with him and want
  // nothing, and they sat between him and the ten who owe money every
  // time he opened the app. Same reason the stream of bills came off this
  // screen: a row he never acts on is a row he scrolls past.
  //
  // `?all=1` shows everyone. With nobody owing and nothing unbilled the
  // split would leave an empty list under a heading, which reads as a
  // fault rather than a good week — so in that case everyone is shown.
  const showAllClients = searchParams.all === "1";
  const remindedRecently = (c: ClientState) =>
    c.remindedDays !== null && c.remindedDays < REMINDED_RECENTLY;
  const needsSomething = clientStates.filter(
    (c) => c.outstanding > 0.005 || c.spentUnbilled > 0.005
  );
  const restCount = clientStates.length - needsSomething.length;
  const visibleClients =
    showAllClients || needsSomething.length === 0 ? clientStates : needsSomething;

  return (
    <main>
      {/* ---------- what he is owed ---------- */}
      <section className="hero -mx-4 -mt-4 rounded-b-[2rem] px-5 pb-6 pt-6 text-white shadow-lift">
        <div className="flex items-baseline justify-between">
          <p className="text-[0.7rem] font-extrabold uppercase tracking-[0.14em] text-teal-200">
            {t.toCollect}
          </p>
          <span className="text-[0.7rem] font-bold text-teal-200">{t.appName}</span>
        </div>

        {outstanding > 0 ? (
          <Link href="/?show=unpaid" className="block no-underline">
            <p className="tnum mt-1 text-[2.6rem] font-extrabold leading-none text-white">
              {formatINR(outstanding, 0)}
            </p>
            <p className="mt-1 text-[0.8rem] font-semibold text-teal-100">
              {unpaid.length === 1
                ? t.fromOneBill
                : t.fromBills.replace("{n}", String(unpaid.length))}
              {oldestDays > 0 ? ` · ${t.oldestDays.replace("{n}", String(oldestDays))}` : ""} →
            </p>
          </Link>
        ) : (
          <p className="mt-2 text-lg font-bold text-teal-100">{t.nothingOutstanding}</p>
        )}

        {/* A bill, not a quote. Since August he has written 24 invoices
            against 7 estimates — the one button above the fold was the
            action he takes least often. The chooser is still a tap away
            on New. */}
        <Link
          href="/documents/new?type=invoice"
          className="btn mt-5 w-full bg-white text-lg text-accent-deep shadow-sm"
        >
          ＋ {t.newInvoice}
        </Link>
      </section>

      {searchParams.saved && (
        <p className="mt-4 rounded-2xl bg-green-100 p-3 text-center font-bold text-green-900">
          {t.saved}
        </p>
      )}

      {owedToLabour > 0 && !show && !q && (
        <Link
          href="/labour"
          className="card mt-4 flex items-center justify-between gap-3 p-4 no-underline"
        >
          <span className="font-semibold text-stone-600">{t.toPayLabour}</span>
          <span className="tnum shrink-0 text-xl font-extrabold text-amber-700">
            {formatINR(owedToLabour, 0)}
          </span>
        </Link>
      )}

      {/* ---------- search + filter ---------- */}
      {!show && (
        <>
          <form method="get" className="mt-6">
            <input
              type="search"
              name="q"
              defaultValue={q}
              placeholder={t.searchPlaceholder}
              className="field"
            />
            {type && <input type="hidden" name="type" value={type} />}
          </form>

          {q && (
            <div className="mt-3 flex gap-2">
              {filters.map((f) => (
                <Link
                  key={f.value}
                  href={
                    f.value
                      ? `/?type=${f.value}&q=${encodeURIComponent(q)}`
                      : `/?q=${encodeURIComponent(q)}`
                  }
                  className={`btn flex-1 text-sm ${
                    type === f.value
                      ? "bg-accent text-white"
                      : "border-2 border-line bg-white text-stone-700"
                  }`}
                >
                  {f.label}
                </Link>
              ))}
            </div>
          )}
        </>
      )}

      {duplicates.length > 0 && !show && !q && (
        <Link
          href="/?show=duplicates"
          className="mt-5 flex items-center justify-between gap-3 rounded-2xl bg-amber-50 px-4 py-3 font-semibold text-amber-900 no-underline"
        >
          <span>{t.possibleDuplicate}</span>
          <span className="shrink-0 underline">{t.openBoth} →</span>
        </Link>
      )}

      {unbilled.length > 0 && !show && !q && (
        <Link
          href="/?show=unbilled"
          className="mt-3 flex items-center justify-between gap-3 rounded-2xl bg-amber-50 px-4 py-3 font-semibold text-amber-900 no-underline"
        >
          <span>
            {t.unbilledWork}
            {" · "}
            <span className="tnum font-extrabold">{formatINR(unbilledTotal, 0)}</span>
          </span>
          <span className="shrink-0 underline">{t.seeThem} →</span>
        </Link>
      )}

      {/* ---------- his customers ----------
           The list of bills that used to live here said the same thing
           four times over — every client's bills are on the client. This
           is the names, and where each one stands. */}
      {!show && !q && (
        <>
          <div className="mt-7 flex items-center justify-between gap-3">
            <h2 className="eyebrow">{t.clients}</h2>
            <Link href="/clients/new" className="text-sm font-bold text-accent">
              + {t.addNewClient.replace("+ ", "")}
            </Link>
          </div>

          {clientStates.length === 0 ? (
            <div className="card mt-3 p-8 text-center">
              <p className="text-lg text-stone-600">{t.noClientsYet}</p>
              <Link href="/clients/new" className="btn-primary mt-5">
                + {t.addNewClient.replace("+ ", "")}
              </Link>
            </div>
          ) : (
            <ul className="mt-3 space-y-2">
              {visibleClients.map((c, i) => (
                <li key={c.id}>
                  <Link href={`/clients/${c.id}`} className="card block p-4">
                    <div className="flex items-start gap-3">
                      <span
                        aria-hidden
                        className="tnum w-5 shrink-0 pt-0.5 text-right text-sm font-bold text-stone-400"
                      >
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-extrabold">{c.name}</span>
                        <span className="mt-0.5 block text-sm text-stone-500">
                          {c.bills === 0
                            ? t.noBillsYet
                            : c.bills === 1
                              ? t.oneBillLabel
                              : t.nBills.replace("{n}", String(c.bills))}
                          {c.waiting > 0 ? (
                            <>
                              {" · "}
                              <span
                                className={
                                  c.waiting >= CHASE_DAYS && !remindedRecently(c)
                                    ? "font-bold text-amber-700"
                                    : ""
                                }
                              >
                                {c.waiting === 1
                                  ? t.waitingOneDay
                                  : t.waitingDays.replace("{n}", String(c.waiting))}
                              </span>
                              {remindedRecently(c) &&
                                ` · ${
                                  c.remindedDays === 0
                                    ? t.remindedTodayShort
                                    : t.remindedShort.replace("{n}", String(c.remindedDays))
                                }`}
                            </>
                          ) : c.spentUnbilled > 0.005 ? null : c.last ? (
                            ` · ${formatDate(c.last)}`
                          ) : (
                            ""
                          )}
                          {/* Its own line when a wait is already on the
                              first, so neither crowds the other. */}
                          {c.spentUnbilled > 0.005 && (
                            <>
                              {c.waiting > 0 ? <br /> : " · "}
                              <span
                                className={
                                  !c.sinceBill || c.spentDays >= BILL_NUDGE_DAYS
                                    ? "font-bold text-amber-700"
                                    : ""
                                }
                              >
                                {(c.sinceBill ? t.boughtSinceBill : t.spentNotBilled).replace(
                                  "{n}",
                                  formatINR(c.spentUnbilled, 0)
                                )}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        {c.outstanding > 0.005 && (
                          <span className="tnum block font-extrabold text-amber-700">
                            {formatINR(c.outstanding, 0)}
                          </span>
                        )}
                        {/* Only where the pill says something the figure
                            beside it cannot. "Sent" next to ₹8,727 and a
                            wait in days is three ways of saying one thing
                            on a 48px row; "Paid" next to no figure at all
                            is a fourth. Draft is money he cannot chase
                            yet, and Part paid explains why the figure is
                            smaller than the bill — those two earn it. */}
                        {(c.status === "draft" || c.status === "partly_paid") && (
                          <span className="mt-1 block">
                            <StatusPill
                              status={c.status}
                              label={t.statusLabels[c.status]}
                              size="sm"
                            />
                          </span>
                        )}
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}

          {/* The settled ones, one line instead of fifteen rows. */}
          {restCount > 0 && !showAllClients && needsSomething.length > 0 && (
            <Link href="/?all=1" className="mt-3 block text-center text-sm font-bold text-accent">
              {t.seeAll} · {restCount} →
            </Link>
          )}
          {showAllClients && (
            <Link href="/" className="mt-3 block text-center text-sm font-bold text-accent">
              ← {t.back}
            </Link>
          )}
        </>
      )}

      {/* ---------- the bills ---------- */}
      {show ? (
        <div className="mt-6 flex items-center justify-between gap-3">
          <h2 className="eyebrow">
            {show === "duplicates"
              ? t.possibleDuplicate
              : show === "unbilled"
                ? t.unbilledWork
                : t.toCollect}
          </h2>
          <Link href="/" className="text-sm font-bold text-accent">
            {t.showAllBills}
          </Link>
        </div>
      ) : q ? (
        <h2 className="eyebrow mt-7">{t.recentBills}</h2>
      ) : null}

      {!show && !q ? null : docs.length === 0 ? (
        show ? (
          <p className="card mt-3 p-8 text-center text-stone-600">{t.nothingHere}</p>
        ) : (
          <div className="card mt-3 p-8 text-center">
            <p className="text-lg text-stone-600">{t.noDocsYet}</p>
            <Link href="/documents/new?type=estimate" className="btn-primary mt-5">
              ＋ {t.newEstimate}
            </Link>
          </div>
        )
      ) : (
        <div className="mt-3 space-y-5">
          {months.map((m) => (
            <section key={m.key}>
              <p className="mb-2 flex items-baseline justify-between">
                <span className="eyebrow">{formatMonth(m.key)}</span>
                {m.billed > 0 && (
                  <span className="tnum text-sm font-bold text-stone-500">
                    {formatINR(m.billed, 0)}
                  </span>
                )}
              </p>
              <ul className="space-y-3">
                {m.docs.map((d) => {
                  const owed = d.type === "invoice" ? balanceOf(d) : 0;
                  return (
                    <li key={d.id}>
                      <Link href={`/documents/${d.id}`} className="card block p-4">
                        <div className="flex items-center justify-between gap-3">
                          <span className="font-extrabold">{d.serial_no}</span>
                          <StatusPill status={d.status} label={t.statusLabels[d.status]} />
                        </div>
                        <p className="mt-1 truncate text-stone-700">
                          {d.clients?.name ?? "—"}
                          {d.site_job ? ` · ${d.site_job}` : ""}
                        </p>
                        <div className="mt-1.5 flex items-center justify-between text-sm text-stone-500">
                          <span>
                            {formatDate(d.doc_date)}
                            {owed > 0.005 && (
                              <span className="font-semibold text-amber-700">
                                {" · "}
                                {t.balanceDue} {formatINR(owed, 0)}
                              </span>
                            )}
                          </span>
                          <span className="tnum text-lg font-extrabold text-ink">
                            {formatINR(Number(d.total), 0)}
                          </span>
                        </div>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </main>
  );
}
