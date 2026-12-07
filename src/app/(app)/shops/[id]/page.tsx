import Link from "next/link";
import { notFound } from "next/navigation";
import { getDict } from "@/lib/i18n";
import { formatDate, formatINR, formatIndianNumber, todayISO } from "@/lib/format";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

// One shop: what he bought there, when, for whom, at what. Every line
// comes from /day — this page enters nothing. Tapping a shop used to open
// straight into an edit form, which answered none of the questions he
// actually has about a shop: how much goes there, and what for.

interface Row {
  id: string;
  date: string;
  item: string;
  qty: number | null;
  unit: string | null;
  amount: number;
  clients: { name: string } | null;
}

export default async function ShopPage({ params }: { params: { id: string } }) {
  const t = getDict();
  const supabase = supabaseServer();
  const [{ data: shop }, { data: raw }] = await Promise.all([
    supabase.from("shops").select("*").eq("id", params.id).maybeSingle(),
    supabase
      .from("expenses")
      .select("id, date, item, qty, unit, amount, clients(name)")
      .eq("shop_id", params.id)
      .order("date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(500),
  ]);
  if (!shop) notFound();
  const rows = (raw ?? []) as unknown as Row[];

  const month = todayISO().slice(0, 7);
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  const thisMonth = rows
    .filter((r) => r.date.startsWith(month))
    .reduce((s, r) => s + Number(r.amount), 0);
  // A "run" is a day he went there, not a line on the receipt.
  const days: { date: string; rows: Row[]; sum: number }[] = [];
  for (const r of rows) {
    let d = days[days.length - 1];
    if (!d || d.date !== r.date) {
      d = { date: r.date, rows: [], sum: 0 };
      days.push(d);
    }
    d.rows.push(r);
    d.sum += Number(r.amount);
  }
  const telHref = shop.phone ? `tel:${String(shop.phone).replace(/[^\d+]/g, "")}` : null;

  return (
    <main>
      <div className="mb-4 flex items-center gap-3">
        <Link href="/shops" className="btn-secondary px-3">
          ← {t.back}
        </Link>
        <h1 className="truncate text-2xl font-extrabold">{shop.name}</h1>
      </div>

      <div className="card p-4">
        {shop.area && <p className="font-semibold text-stone-700">{shop.area}</p>}
        {shop.address && <p className="text-stone-700">{shop.address}</p>}
        {shop.phone && <p className="text-stone-700">{shop.phone}</p>}
        {shop.notes && <p className="mt-1 text-sm text-stone-500">{shop.notes}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {telHref && (
            <a href={telHref} className="btn-secondary">
              {t.callShop}
            </a>
          )}
          <Link href={`/shops/${shop.id}/edit`} className="btn-secondary">
            {t.edit}
          </Link>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2">
        <div className="card p-3">
          <p className="text-xs font-semibold text-stone-500">{t.shopSpent}</p>
          <p className="tnum mt-0.5 text-lg font-extrabold">{formatINR(total, 0)}</p>
        </div>
        <div className="card p-3">
          <p className="text-xs font-semibold text-stone-500">{t.shopThisMonth}</p>
          <p className="tnum mt-0.5 text-lg font-extrabold">{formatINR(thisMonth, 0)}</p>
        </div>
        <div className="card p-3">
          <p className="text-xs font-semibold text-stone-500">{t.shopRuns}</p>
          <p className="tnum mt-0.5 text-lg font-extrabold">{days.length}</p>
        </div>
        <div className="card p-3">
          <p className="text-xs font-semibold text-stone-500">{t.shopLastVisit}</p>
          <p className="mt-0.5 text-lg font-extrabold">
            {days[0] ? formatDate(days[0].date) : "—"}
          </p>
        </div>
      </div>

      {days.length === 0 ? (
        <p className="card mt-4 p-8 text-center text-stone-600">{t.shopNothingYet}</p>
      ) : (
        <div className="mt-6 space-y-5">
          {days.map((d) => (
            <section key={d.date}>
              <p className="mb-2 flex items-baseline justify-between">
                <Link href={`/day?d=${d.date}`} className="eyebrow no-underline">
                  {formatDate(d.date)}
                </Link>
                <span className="tnum text-sm font-bold text-stone-500">
                  {formatINR(d.sum, 0)}
                </span>
              </p>
              <ul className="card divide-y divide-line">
                {d.rows.map((r) => {
                  const qty = Number(r.qty);
                  return (
                    <li key={r.id}>
                      <Link
                        href={`/expenses/${r.id}/edit`}
                        className="flex items-start justify-between gap-3 p-3 no-underline"
                      >
                        <span className="min-w-0">
                          <span className="block font-semibold">{r.item}</span>
                          <span className="block text-sm text-stone-500">
                            {r.clients?.name ?? t.shopNoCustomer}
                          </span>
                        </span>
                        <span className="shrink-0 text-right">
                          <span className="tnum block font-extrabold">
                            {formatINR(Number(r.amount), 0)}
                          </span>
                          {qty > 0 && (
                            <span className="tnum block text-xs text-stone-500">
                              {formatIndianNumber(qty, 2).replace(/\.?0+$/, "")} {r.unit || "Nos"}
                              {qty !== 1 &&
                                ` × ${formatINR(
                                  Number(r.amount) / qty,
                                  Number(r.amount) % qty === 0 ? 0 : 2
                                )}`}
                            </span>
                          )}
                        </span>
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
