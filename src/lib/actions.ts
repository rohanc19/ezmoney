"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { computeServiceCharge, computeTotals } from "@/lib/gst";
import { derivePaymentState, round2, sumPayments } from "@/lib/payments";
import { todayISO } from "@/lib/format";
import { itemKey } from "@/lib/prices";
import { suggestForRateCard } from "@/lib/spelling-rate-card";
import { supabaseServer } from "@/lib/supabase/server";
import { splitDay } from "@/lib/split";
import { STATES } from "@/lib/types";
import { IS_DEMO } from "@/lib/demo";

// ---------- auth ----------

/**
 * There is one user, and he is the only one there will be, so asking him
 * to type an email address on a phone keyboard before he can see his own
 * bills is a tax with nothing on the other side of it. `APP_LOGIN_EMAIL`
 * holds the account and the server fills it in; he types a password.
 *
 * This stays a real `signInWithPassword` against Supabase Auth, which
 * matters more than it looks: twenty RLS policies across seven migrations
 * are written `auth.uid() = user_id`, so a password gate of our own in
 * front of an anonymous client would deny every row in the database. The
 * email moves off the screen; nothing moves out of Supabase.
 *
 * The variable is read server-side only — no `NEXT_PUBLIC_` — so the
 * address never reaches the browser.
 *
 * When it is unset the form falls back to the email it was given, and the
 * login page keeps rendering the field. That is deliberate: code and
 * environment variables do not deploy together, and whichever lands first,
 * he can still get in.
 */
export async function login(formData: FormData) {
  const supabase = supabaseServer();
  const configured = (process.env.APP_LOGIN_EMAIL ?? "").trim();
  const email = configured || String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) redirect("/login?error=1");
  redirect("/");
}

/**
 * The demo copy's door: one tap, no password to pass around. The demo
 * account's password lives in `DEMO_PASSWORD` on the demo's Vercel project
 * and nowhere else, and this is still a real Supabase sign-in, for the
 * same RLS reason as above. On his app `DEMO_MODE` is unset, so this does
 * nothing but send the visitor back to the login screen.
 */
export async function demoLogin() {
  const password = process.env.DEMO_PASSWORD ?? "";
  const email = (process.env.APP_LOGIN_EMAIL ?? "").trim();
  if (!IS_DEMO || !password || !email) redirect("/login?error=1");
  const supabase = supabaseServer();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) redirect("/login?error=1");
  redirect("/");
}

export async function logout() {
  const supabase = supabaseServer();
  await supabase.auth.signOut();
  redirect("/login");
}

// ---------- language ----------

export async function setLanguage(formData: FormData) {
  const lang = formData.get("lang") === "kn" ? "kn" : "en";
  cookies().set("lang", lang, { maxAge: 60 * 60 * 24 * 365 * 5, path: "/" });
  revalidatePath("/", "layout");
  redirect("/settings?saved=1");
}

// ---------- helpers ----------

async function requireUser() {
  const supabase = supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  return { supabase, user };
}

interface ItemInput {
  description: string;
  qty: number;
  unit: string;
  rate: number;
  hsn_sac: string;
  /** Which part of the job. Empty on an ordinary flat bill. */
  section: string;
}

function parseItems(json: string): ItemInput[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => {
      const o = r as Record<string, unknown>;
      return {
        description: String(o.description ?? "").trim(),
        qty: Number(o.qty) || 0,
        unit: String(o.unit ?? "Nos"),
        rate: Number(o.rate) || 0,
        hsn_sac: String(o.hsn_sac ?? "").trim(),
        section: String(o.section ?? "").trim().slice(0, 60),
      };
    })
    .filter((i) => i.description.length > 0);
}

function stateName(code: string): string {
  return STATES.find((s) => s.code === code)?.name ?? "";
}

// ---------- documents ----------

export async function saveDocument(formData: FormData) {
  const { supabase, user } = await requireUser();

  const id = String(formData.get("id") ?? "");
  const type = formData.get("type") === "invoice" ? "invoice" : "estimate";
  const doc_date = String(formData.get("doc_date") ?? "") || todayISO();
  // Optional: blank means the bill carries no due date and prints none.
  const due_date = String(formData.get("due_date") ?? "").trim() || null;
  const site_job = String(formData.get("site_job") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();
  const status = String(formData.get("status") ?? "draft");
  const items = parseItems(String(formData.get("items_json") ?? "[]"));

  // client: existing id, or create a new one inline
  let client_id: string | null = String(formData.get("client_id") ?? "") || null;
  if (client_id === "__new") {
    const name = String(formData.get("new_client_name") ?? "").trim();
    if (name) {
      const code = String(formData.get("new_client_state") ?? "").trim();
      const { data: c, error } = await supabase
        .from("clients")
        .insert({
          user_id: user.id,
          name,
          phone: String(formData.get("new_client_phone") ?? "").trim(),
          email: String(formData.get("new_client_email") ?? "").trim(),
          address: String(formData.get("new_client_address") ?? "").trim(),
          state_code: code,
          state_name: stateName(code),
        })
        .select("id")
        .single();
      if (error) throw error;
      client_id = c.id;
    } else {
      client_id = null;
    }
  }

  const { data: profile } = await supabase
    .from("business_profile")
    .select("gst_enabled, gst_rate, state_code, default_hsn_sac, service_charge_label")
    .eq("user_id", user.id)
    .maybeSingle();

  // Place of supply: the client's state, falling back to his own.
  let placeOfSupply = profile?.state_code ?? "";
  if (client_id) {
    const { data: client } = await supabase
      .from("clients")
      .select("state_code")
      .eq("id", client_id)
      .maybeSingle();
    if (client?.state_code) placeOfSupply = client.state_code;
  }

  // Service charge — his fee for the job, on top of the items.
  const scModeRaw = String(formData.get("service_charge_mode") ?? "none");
  const service_charge_mode = ["percent", "amount"].includes(scModeRaw) ? scModeRaw : "none";
  const service_charge_value = Math.max(0, Number(formData.get("service_charge_value")) || 0);
  const service_charge_label =
    String(formData.get("service_charge_label") ?? "").trim() ||
    profile?.service_charge_label ||
    "Service Charge";

  const gstRate = Number(profile?.gst_rate ?? 0.18);
  const taxLines = items.map((i) => ({
    description: i.description,
    qty: i.qty,
    unit: i.unit,
    rate: i.rate,
    amount: i.qty * i.rate,
    hsn_sac: i.hsn_sac || (profile?.default_hsn_sac ?? ""),
    gst_rate: gstRate,
    section: i.section,
  }));

  const itemsSubtotal = taxLines.reduce((s, i) => s + i.amount, 0);
  const service_charge_amount = computeServiceCharge(
    itemsSubtotal,
    service_charge_mode,
    service_charge_value
  );

  const totals = computeTotals(taxLines, {
    gstEnabled: profile?.gst_enabled ?? false,
    sellerStateCode: profile?.state_code ?? "",
    placeOfSupplyCode: placeOfSupply,
    fallbackRate: gstRate,
    serviceCharge: service_charge_amount,
  });

  const docFields = {
    doc_date,
    due_date,
    client_id,
    site_job,
    status,
    service_charge_mode,
    service_charge_value,
    service_charge_amount,
    service_charge_label,
    subtotal: totals.subtotal,
    taxable_value: totals.taxableValue,
    gst_amount: totals.gstAmount,
    cgst_amount: totals.cgst,
    sgst_amount: totals.sgst,
    igst_amount: totals.igst,
    place_of_supply: placeOfSupply,
    total: totals.total,
    notes,
  };

  let docId = id;
  if (!id) {
    const { data: serial, error: serialError } = await supabase.rpc("next_serial", {
      p_type: type,
    });
    if (serialError) throw serialError;
    const { data: doc, error } = await supabase
      .from("documents")
      .insert({ user_id: user.id, type, serial_no: serial as string, ...docFields })
      .select("id")
      .single();
    if (error) throw error;
    docId = doc.id;
  } else {
    const { error } = await supabase
      .from("documents")
      .update(docFields)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
    await supabase.from("line_items").delete().eq("document_id", id).eq("user_id", user.id);
  }

  // The shop runs that went onto this bill. Cleared and re-set from what
  // the form sent, so a purchase he removed from the bill goes back to
  // being offered — the mark must follow the bill, not the first save.
  {
    let used: string[] = [];
    try {
      const raw = JSON.parse(String(formData.get("used_expense_ids") ?? "[]"));
      if (Array.isArray(raw)) used = raw.map(String).filter(Boolean);
    } catch {
      /* a malformed list simply bills nothing — never block the save */
    }
    await supabase
      .from("expenses")
      .update({ billed_document_id: null })
      .eq("user_id", user.id)
      .eq("billed_document_id", docId);
    if (used.length > 0) {
      await supabase
        .from("expenses")
        .update({ billed_document_id: docId })
        .eq("user_id", user.id)
        .in("id", used);
    }
  }

  if (taxLines.length > 0) {
    const { error } = await supabase.from("line_items").insert(
      taxLines.map((i, idx) => ({
        user_id: user.id,
        document_id: docId,
        position: idx + 1,
        description: i.description,
        qty: i.qty,
        unit: i.unit,
        rate: i.rate,
        amount: i.amount,
        hsn_sac: i.hsn_sac,
        gst_rate: i.gst_rate,
        section: i.section,
      }))
    );
    if (error) throw error;

    // Learn his rates: anything billed gets remembered for next time.
    await learnRateCard(
      user.id,
      taxLines.map((i) => ({
        description: i.description,
        unit: i.unit,
        rate: i.rate,
        hsn_sac: i.hsn_sac,
      }))
    );
  }

  // Editing a bill can move the total past, or back under, what has
  // already been received.
  await syncPaymentState(user.id, docId);

  revalidatePath("/");
  redirect(`/documents/${docId}?saved=1`);
}

export async function setDocumentStatus(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  // 'paid' and 'partly_paid' are derived from the payments table, never
  // set by hand — otherwise a bill could read Paid with no money against it.
  if (!["draft", "sent", "approved", "rejected"].includes(status)) return;
  const { error } = await supabase
    .from("documents")
    .update({ status })
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/");
  redirect(`/documents/${id}?saved=1`);
}

/**
 * Called when he shares a bill — saves the PDF, opens WhatsApp, opens
 * Gmail. Sending it is what makes it sent, so he never has to say so.
 * Silent by design: it must not interrupt the share it is attached to.
 */
export async function markSentIfDraft(documentId: string) {
  const { supabase, user } = await requireUser();
  const { data: doc } = await supabase
    .from("documents")
    .select("status")
    .eq("id", documentId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!doc || doc.status !== "draft") return;

  const { error } = await supabase
    .from("documents")
    .update({ status: "sent" })
    .eq("id", documentId)
    .eq("user_id", user.id);
  if (error) {
    console.error("could not mark sent", error);
    return;
  }
  revalidatePath(`/documents/${documentId}`);
  revalidatePath("/");
}

/**
 * He has just opened WhatsApp with a reminder for this customer.
 *
 * Records when, so Home can tell a customer chased yesterday from one
 * nobody has asked in a month. And the reminder lists every unpaid bill
 * with its amount, so a draft among them has now reached the customer —
 * sharing is sending, the same rule as the buttons on a bill.
 */
export async function markReminded(clientId: string) {
  const { supabase, user } = await requireUser();
  const { error } = await supabase
    .from("clients")
    .update({ last_reminded_at: new Date().toISOString() })
    .eq("id", clientId)
    .eq("user_id", user.id);
  if (error) {
    console.error("could not record reminder", error);
    return;
  }
  const { data: drafts } = await supabase
    .from("documents")
    .select("id, total, amount_received")
    .eq("client_id", clientId)
    .eq("user_id", user.id)
    .eq("type", "invoice")
    .eq("status", "draft");
  const owing = (drafts ?? [])
    .filter((d) => Number(d.total) - Number(d.amount_received) > 0.005)
    .map((d) => d.id);
  if (owing.length > 0) {
    await supabase
      .from("documents")
      .update({ status: "sent" })
      .in("id", owing)
      .eq("user_id", user.id);
  }
  revalidatePath(`/clients/${clientId}`);
  revalidatePath("/");
}

export async function deleteDocument(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const { error } = await supabase.from("documents").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/");
  redirect("/");
}

// One click: approved estimate → draft invoice with a fresh INV serial,
// everything copied, linked back to the estimate. Editable before sending.
export async function convertToInvoice(formData: FormData) {
  const { supabase, user } = await requireUser();
  const estimateId = String(formData.get("id") ?? "");

  const { data: est, error: e1 } = await supabase
    .from("documents")
    .select("*")
    .eq("id", estimateId)
    .eq("user_id", user.id)
    .single();
  if (e1) throw e1;
  // One estimate, one invoice. Tapping "Make the invoice" twice — or once
  // on a phone that did not look like it had responded — used to mint a
  // second bill for the same job, and both then counted towards what he
  // was owed. He had ₹38,062 of one apartment job on the books twice.
  const { data: already } = await supabase
    .from("documents")
    .select("id")
    .eq("linked_estimate_id", estimateId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (already) redirect(`/documents/${already.id}`);

  const { data: items, error: e2 } = await supabase
    .from("line_items")
    .select("*")
    .eq("document_id", estimateId)
    .order("position");
  if (e2) throw e2;

  const { data: serial, error: e3 } = await supabase.rpc("next_serial", { p_type: "invoice" });
  if (e3) throw e3;

  const { data: inv, error: e4 } = await supabase
    .from("documents")
    .insert({
      user_id: user.id,
      type: "invoice",
      serial_no: serial as string,
      doc_date: todayISO(),
      client_id: est.client_id,
      site_job: est.site_job,
      status: "draft",
      linked_estimate_id: est.id,
      subtotal: est.subtotal,
      taxable_value: est.taxable_value,
      gst_amount: est.gst_amount,
      cgst_amount: est.cgst_amount,
      sgst_amount: est.sgst_amount,
      igst_amount: est.igst_amount,
      place_of_supply: est.place_of_supply,
      service_charge_mode: est.service_charge_mode ?? "none",
      service_charge_value: est.service_charge_value ?? 0,
      service_charge_amount: est.service_charge_amount ?? 0,
      service_charge_label: est.service_charge_label ?? "Service Charge",
      total: est.total,
      notes: est.notes,
    })
    .select("id")
    .single();
  if (e4) throw e4;

  if (items && items.length > 0) {
    const { error: e5 } = await supabase.from("line_items").insert(
      items.map((i) => ({
        user_id: user.id,
        document_id: inv.id,
        position: i.position,
        description: i.description,
        qty: i.qty,
        unit: i.unit,
        rate: i.rate,
        amount: i.amount,
        hsn_sac: i.hsn_sac ?? "",
        gst_rate: i.gst_rate ?? 0,
        section: i.section ?? "",
      }))
    );
    if (e5) throw e5;
  }

  revalidatePath("/");
  redirect(`/documents/${inv.id}/edit`);
}

// ---------- rate card ----------

async function learnRateCard(
  userId: string,
  items: { description: string; unit: string; rate: number; hsn_sac: string }[]
) {
  const supabase = supabaseServer();
  const wanted = items.filter((i) => i.description && i.rate > 0);
  if (wanted.length === 0) return;

  // A bill can list the same thing on two lines; the rate card holds one
  // row per description, so the last one on the bill wins.
  const byDescription = new Map<string, (typeof wanted)[number]>();
  for (const i of wanted) byDescription.set(i.description, i);
  const names = [...byDescription.keys()];

  // Two round-trips for the whole bill, not two per line. This runs on
  // every save, from a phone on site, against a database in Singapore —
  // a twelve-line bill used to add twenty-four sequential trips to the
  // one button he presses most.
  const { data: existing } = await supabase
    .from("rate_card_items")
    .select("description, times_used, hsn_sac")
    .eq("user_id", userId)
    .in("description", names);

  const known = new Map(
    (existing ?? []).map((r) => [
      r.description as string,
      { times: Number(r.times_used) || 0, hsn: (r.hsn_sac as string) ?? "" },
    ])
  );
  const now = new Date().toISOString();

  const { error } = await supabase.from("rate_card_items").upsert(
    names.map((name) => {
      const i = byDescription.get(name)!;
      const prev = known.get(name);
      return {
        user_id: userId,
        description: name,
        unit: i.unit,
        rate: i.rate,
        // A bill without an HSN typed must not wipe the one already saved.
        hsn_sac: i.hsn_sac || prev?.hsn || "",
        // The column defaults to 'Work', which filed every wire and pipe
        // he ever billed as labour. Almost everything on a bill is a
        // thing he bought; only the labour lines are work.
        category: /labou?r|service|charges|wages|installation|instalation/i.test(name)
          ? "Work"
          : "Material",
        times_used: (prev?.times ?? 0) + 1,
        last_used_at: now,
      };
    }),
    { onConflict: "user_id,description" }
  );
  // Learning his rates is a convenience, not the point of saving a bill.
  if (error) console.error("rate card learning failed", error);
}

export async function saveRateCardItem(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const row = {
    description: String(formData.get("description") ?? "").trim(),
    unit: String(formData.get("unit") ?? "Nos"),
    rate: Number(formData.get("rate")) || 0,
    hsn_sac: String(formData.get("hsn_sac") ?? "").trim(),
    category: String(formData.get("category") ?? "Work"),
  };
  if (!row.description) redirect("/rate-card");

  if (id) {
    const { error } = await supabase
      .from("rate_card_items")
      .update(row)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from("rate_card_items")
      .upsert({ user_id: user.id, ...row }, { onConflict: "user_id,description" });
    if (error) throw error;
  }
  revalidatePath("/rate-card");
  redirect("/rate-card?saved=1");
}

/**
 * Accept one proposed spelling on a saved item. The corrected text comes
 * from `suggest` on the server, not from the page, so a stale tab cannot
 * write something the current dictionary would not propose.
 */
export async function fixRateCardSpelling(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  if (!id) redirect("/rate-card?fix=1");

  const { data: item } = await supabase
    .from("rate_card_items")
    .select("description")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  const fixed = item ? suggestForRateCard(item.description) : null;
  if (!fixed) redirect("/rate-card?fix=1");

  const { error } = await supabase
    .from("rate_card_items")
    .update({ description: fixed })
    .eq("id", id)
    .eq("user_id", user.id);

  // The list is unique on (user_id, description). If he already has the
  // correctly spelled item saved, the corrected row is that same item
  // twice, so drop this one. Only a real collision gets here — the
  // database decides, not a looser comparison of our own, which would
  // delete rows that were never going to clash.
  if (error) {
    if (error.code !== "23505") throw error;
    const { error: delError } = await supabase
      .from("rate_card_items")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);
    if (delError) throw delError;
  }
  revalidatePath("/rate-card");
  redirect("/rate-card?fix=1");
}

export async function deleteRateCardItem(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const { error } = await supabase
    .from("rate_card_items")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/rate-card");
  redirect("/rate-card");
}

// ---------- expenses ----------

async function storeReceipt(userId: string, file: File | null): Promise<string | null> {
  if (!file || file.size === 0) return null;
  const supabase = supabaseServer();
  const ext = file.type === "image/png" ? "png" : "jpg";
  const path = `${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { error } = await supabase.storage
    .from("receipts")
    .upload(path, file, { contentType: file.type || "image/jpeg", upsert: false });
  if (error) {
    console.error("receipt upload failed", error);
    return null;
  }
  return path;
}

/**
 * One line of the day book. His evening habit is a list, not a form per
 * item — so this takes only what he would write down (what, how much)
 * and sends him straight back to the same day to write the next one.
 */
export async function addDayExpense(formData: FormData) {
  const { supabase, user } = await requireUser();
  const date = String(formData.get("date") ?? "") || todayISO();
  const item = String(formData.get("item") ?? "").trim();
  const amount = Number(formData.get("amount")) || 0;

  const qty = Math.max(0, Number(formData.get("qty")) || 0);
  const unit = String(formData.get("unit") ?? "").trim();
  const shop_id = String(formData.get("shop_id") ?? "") || null;

  // A blank line is him tapping Add with nothing typed. Say nothing,
  // change nothing, stay on the day.
  if (item && amount !== 0) {
    let vendor = "";
    if (shop_id) {
      const { data: shop } = await supabase
        .from("shops")
        .select("name")
        .eq("id", shop_id)
        .eq("user_id", user.id)
        .maybeSingle();
      vendor = shop?.name ?? "";
    }

    const { error } = await supabase.from("expenses").insert({
      user_id: user.id,
      date,
      category: String(formData.get("category") ?? "Materials"),
      item,
      vendor,
      shop_id,
      qty,
      unit,
      amount,
      paid_via: String(formData.get("paid_via") ?? "Cash"),
      client_id: String(formData.get("client_id") ?? "") || null,
      notes: "",
    });
    if (error) throw error;

    // What one of them cost, at that shop, on that day. Recording the
    // evening is the only way prices get into the book now — asking him
    // to keep a separate price list by hand produced five prices in two
    // years. A quantity is what makes a total into a price, so a line
    // without one buys nothing for the book and is simply skipped.
    if (shop_id && qty > 0) {
      const rate = round2(amount / qty);
      if (rate > 0) {
        const { error: priceError } = await supabase.from("item_prices").insert({
          user_id: user.id,
          shop_id,
          item,
          item_key: itemKey(item),
          unit: unit || "Nos",
          rate,
          seen_on: date,
          source: "day",
          notes: "",
        });
        if (priceError) throw priceError;
      }
    }
  }
  revalidatePath("/day");
  redirect(`/day?d=${date}`);
}

export async function deleteDayExpense(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const date = String(formData.get("date") ?? "") || todayISO();
  if (id) {
    const { error } = await supabase
      .from("expenses")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
  }
  revalidatePath("/day");
  redirect(`/day?d=${date}`);
}

export async function saveExpense(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");

  const photo = formData.get("receipt");
  const uploadedPath = await storeReceipt(user.id, photo instanceof File ? photo : null);
  const removePhoto = formData.get("remove_receipt") === "1";
  const existingPath = String(formData.get("existing_receipt") ?? "") || null;

  let receipt_path: string | null = existingPath;
  if (uploadedPath) receipt_path = uploadedPath;
  if (removePhoto && !uploadedPath) receipt_path = null;

  if ((removePhoto || uploadedPath) && existingPath) {
    await supabase.storage.from("receipts").remove([existingPath]);
  }

  const row = {
    date: String(formData.get("date") ?? "") || todayISO(),
    category: String(formData.get("category") ?? "Materials"),
    item: String(formData.get("item") ?? "").trim(),
    vendor: String(formData.get("vendor") ?? "").trim(),
    amount: Number(formData.get("amount")) || 0,
    client_id: String(formData.get("client_id") ?? "") || null,
    paid_via: String(formData.get("paid_via") ?? "Cash"),
    notes: String(formData.get("notes") ?? "").trim(),
    receipt_path,
  };
  // Back to the day the line belongs to. This used to return to a flat
  // list of every expense ever, which is the screen that no longer exists.
  const back = `/day?d=${row.date}`;
  if (!row.item) redirect(back);

  // `row` deliberately carries no qty, unit or shop_id, and an update only
  // writes the columns it names — so editing a line here leaves the three
  // fields the price book is built on exactly as /day recorded them.
  // Creating one here would have left them null, which is why there is no
  // longer a path that does.
  if (id) {
    const { error } = await supabase
      .from("expenses")
      .update(row)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from("expenses").insert({ user_id: user.id, ...row });
    if (error) throw error;
  }
  revalidatePath(back);
  revalidatePath("/day");
  redirect(`${back}&saved=1`);
}

export async function deleteExpense(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const path = String(formData.get("receipt_path") ?? "");
  if (path) await supabase.storage.from("receipts").remove([path]);
  const { error } = await supabase.from("expenses").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  const back = String(formData.get("from") ?? "");
  const to = /^\d{4}-\d{2}-\d{2}$/.test(back) ? `/day?d=${back}` : "/day";
  revalidatePath("/day");
  redirect(to);
}

// ---------- clients ----------

export async function saveClient(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const code = String(formData.get("state_code") ?? "").trim();
  const row = {
    name: String(formData.get("name") ?? "").trim(),
    phone: String(formData.get("phone") ?? "").trim(),
    email: String(formData.get("email") ?? "").trim(),
    address: String(formData.get("address") ?? "").trim(),
    notes: String(formData.get("notes") ?? "").trim(),
    state_code: code,
    state_name: stateName(code),
    gstin: String(formData.get("gstin") ?? "").trim() || null,
    pan: String(formData.get("pan") ?? "").trim(),
  };
  if (!row.name) redirect("/clients");

  if (id) {
    const { error } = await supabase
      .from("clients")
      .update(row)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
    revalidatePath(`/clients/${id}`);
    redirect(`/clients/${id}?saved=1`);
  }
  // "Gopinath relation" and "Gopinath Relation" were two records for one
  // customer. A name he already uses means the same person.
  const { data: existing } = await supabase
    .from("clients")
    .select("id")
    .eq("user_id", user.id)
    .ilike("name", row.name)
    .maybeSingle();
  if (existing) {
    revalidatePath("/clients");
    redirect(`/clients/${existing.id}?exists=1`);
  }

  const { data, error } = await supabase
    .from("clients")
    .insert({ user_id: user.id, ...row })
    .select("id")
    .single();
  if (error) throw error;
  revalidatePath("/clients");
  redirect(`/clients/${data.id}?saved=1`);
}

/**
 * Deleting a client is refused while any bill or expense still points at
 * them. documents.client_id is `on delete set null`, so allowing it would
 * silently strip the customer's name off invoices he has already issued —
 * a GST document with a hole in it. Junk entries can still be cleared,
 * which is the only case he actually needs.
 */
export async function deleteClient(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  if (!id) redirect("/clients");

  const [{ count: docCount }, { count: expenseCount }] = await Promise.all([
    supabase
      .from("documents")
      .select("id", { count: "exact", head: true })
      .eq("client_id", id)
      .eq("user_id", user.id),
    supabase
      .from("expenses")
      .select("id", { count: "exact", head: true })
      .eq("client_id", id)
      .eq("user_id", user.id),
  ]);

  // Say what is in the way, not just "no" — he cannot act on a refusal
  // that does not name what is holding it.
  if ((docCount ?? 0) > 0 || (expenseCount ?? 0) > 0) {
    redirect(`/clients/${id}?inuse=1&bills=${docCount ?? 0}&spent=${expenseCount ?? 0}`);
  }

  const { error } = await supabase.from("clients").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/clients");
  redirect("/clients");
}

// ---------- business profile ----------

export async function saveProfile(formData: FormData) {
  const { supabase, user } = await requireUser();
  const code = String(formData.get("state_code") ?? "29").trim();
  const row = {
    user_id: user.id,
    business_name: String(formData.get("business_name") ?? "").trim(),
    proprietor_name: String(formData.get("proprietor_name") ?? "").trim(),
    address: String(formData.get("address") ?? "").trim(),
    city_pin: String(formData.get("city_pin") ?? "").trim(),
    phone: String(formData.get("phone") ?? "").trim(),
    email: String(formData.get("email") ?? "").trim(),
    gstin: String(formData.get("gstin") ?? "").trim() || null,
    gst_enabled: formData.get("gst_enabled") === "on",
    gst_rate: Number(formData.get("gst_rate")) || 0.18,
    state_code: code,
    state_name: stateName(code) || "Karnataka",
    default_hsn_sac: String(formData.get("default_hsn_sac") ?? "").trim(),
    logo_url: String(formData.get("logo_url") ?? "").trim(),
    default_service_charge_percent: Number(formData.get("default_service_charge_percent")) || 0,
    service_charge_label:
      String(formData.get("service_charge_label") ?? "").trim() || "Service Charge",
    bank_name: String(formData.get("bank_name") ?? "").trim(),
    bank_branch: String(formData.get("bank_branch") ?? "").trim(),
    account_no: String(formData.get("account_no") ?? "").trim(),
    ifsc: String(formData.get("ifsc") ?? "").trim(),
    upi_id: String(formData.get("upi_id") ?? "").trim(),
    payment_terms: String(formData.get("payment_terms") ?? "").trim(),
    estimate_validity_note: String(formData.get("estimate_validity_note") ?? "").trim(),
    terms: String(formData.get("terms") ?? "").trim(),
  };
  const { error } = await supabase.from("business_profile").upsert(row);
  if (error) throw error;
  revalidatePath("/", "layout");
  redirect("/settings?saved=1");
}

// ---------- labour: the people he hires ----------

export async function saveWorker(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const row = {
    name: String(formData.get("name") ?? "").trim(),
    phone: String(formData.get("phone") ?? "").trim(),
    skill: String(formData.get("skill") ?? "Helper"),
    daily_rate: Number(formData.get("daily_rate")) || 0,
    address: String(formData.get("address") ?? "").trim(),
    notes: String(formData.get("notes") ?? "").trim(),
    active: formData.get("active") !== "off",
  };
  if (!row.name) redirect("/labour");

  if (id) {
    const { error } = await supabase
      .from("workers")
      .update(row)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
    revalidatePath(`/labour/${id}`);
    redirect(`/labour/${id}?saved=1`);
  }
  const { data, error } = await supabase
    .from("workers")
    .insert({ user_id: user.id, ...row })
    .select("id")
    .single();
  if (error) throw error;
  revalidatePath("/labour");
  redirect(`/labour/${data.id}?saved=1`);
}

export async function deleteWorker(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  // The entries go with the person (cascade in the schema).
  const { error } = await supabase.from("workers").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/labour");
  redirect("/labour");
}

/**
 * One line in a person's book. Work rows carry days x rate; payment and
 * advance rows carry the money handed over. Either way `amount` holds the
 * rupee figure, so a balance is a single sum.
 */
export async function saveWorkerEntry(formData: FormData) {
  const { supabase, user } = await requireUser();
  const worker_id = String(formData.get("worker_id") ?? "");
  if (!worker_id) redirect("/labour");

  const kindRaw = String(formData.get("kind") ?? "work");
  const kind = ["work", "payment", "advance"].includes(kindRaw) ? kindRaw : "work";
  const entry_date =
    String(formData.get("entry_date") ?? "") || todayISO();

  let days = 0;
  let rate = 0;
  let amount = 0;
  if (kind === "work") {
    days = Number(formData.get("days")) || 0;
    rate = Number(formData.get("rate")) || 0;
    // A typed total wins over the arithmetic — some jobs are a lump sum.
    const typed = Number(formData.get("amount")) || 0;
    amount = typed > 0 ? typed : days * rate;
  } else {
    amount = Number(formData.get("amount")) || 0;
  }
  if (amount <= 0) redirect(`/labour/${worker_id}`);

  const { error } = await supabase.from("worker_entries").insert({
    user_id: user.id,
    worker_id,
    entry_date,
    kind,
    days,
    rate,
    site_job: String(formData.get("site_job") ?? "").trim(),
    client_id: String(formData.get("client_id") ?? "") || null,
    paid_via: kind === "work" ? "Cash" : String(formData.get("paid_via") ?? "Cash"),
    amount: round2(amount),
    notes: String(formData.get("notes") ?? "").trim(),
  });
  if (error) throw error;

  const back = String(formData.get("return_to") ?? "") || `/labour/${worker_id}`;
  revalidatePath(back);
  revalidatePath(`/labour/${worker_id}`);
  revalidatePath("/labour");
  redirect(`${back}${back.includes("?") ? "&" : "?"}saved=1`);
}

export async function deleteWorkerEntry(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const worker_id = String(formData.get("worker_id") ?? "");
  const { error } = await supabase
    .from("worker_entries")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;
  const back = String(formData.get("return_to") ?? "") || `/labour/${worker_id}`;
  revalidatePath(back);
  revalidatePath(`/labour/${worker_id}`);
  revalidatePath("/labour");
  redirect(back);
}

// ---------- bill scanner ----------

/**
 * Runs one tiny live request against the scanner and reports back in
 * plain words. It is the difference between "not set up yet" and knowing
 * that billing needs switching on in Google Cloud.
 */
export async function checkScanner() {
  await requireUser();
  const { probeProvider } = await import("@/lib/scan/providers");
  const status = await probeProvider();
  cookies().set("scan_check", JSON.stringify(status), { maxAge: 300, path: "/" });
  redirect("/settings?scan=1#scanner");
}

// ---------- shops & prices ----------

export async function saveShop(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const row = {
    name: String(formData.get("name") ?? "").trim(),
    area: String(formData.get("area") ?? "").trim(),
    phone: String(formData.get("phone") ?? "").trim(),
    address: String(formData.get("address") ?? "").trim(),
    notes: String(formData.get("notes") ?? "").trim(),
  };
  if (!row.name) redirect("/shops");

  if (id) {
    const { error } = await supabase
      .from("shops")
      .update(row)
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) throw error;
    revalidatePath("/shops");
    redirect("/shops?saved=1");
  }
  const { data, error } = await supabase
    .from("shops")
    .insert({ user_id: user.id, ...row })
    .select("id")
    .single();
  if (error) throw error;
  revalidatePath("/shops");
  redirect("/shops?saved=1");
}

export async function deleteShop(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const { error } = await supabase.from("shops").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/shops");
  redirect("/shops");
}

/**
 * The one that makes the price book worth having: the lines just read off
 * a photographed supplier bill, saved as today's prices at that shop, in
 * one tap. A price book nobody fills is a price book nobody reads.
 */
export async function savePricesFromScan(payload: {
  shopId: string;
  newShopName: string;
  newShopArea: string;
  seenOn: string;
  items: { item: string; unit: string; rate: number }[];
}): Promise<{ saved: number; shopName: string }> {
  const { supabase, user } = await requireUser();

  let shopId = payload.shopId;
  let shopName = "";
  if (shopId === "__new" || !shopId) {
    const name = payload.newShopName.trim();
    if (!name) return { saved: 0, shopName: "" };

    // He may have bought here before under the same name. Reuse that shop
    // rather than upserting over it — an upsert would blank the area he
    // typed in the first time.
    const { data: existing } = await supabase
      .from("shops")
      .select("id, name")
      .eq("user_id", user.id)
      .eq("name", name)
      .maybeSingle();

    if (existing) {
      shopId = existing.id;
      shopName = existing.name;
    } else {
      const { data: shop, error } = await supabase
        .from("shops")
        .insert({ user_id: user.id, name, area: payload.newShopArea.trim() })
        .select("id, name")
        .single();
      if (error) throw error;
      shopId = shop.id;
      shopName = shop.name;
    }
  } else {
    const { data: shop } = await supabase
      .from("shops")
      .select("name")
      .eq("id", shopId)
      .maybeSingle();
    shopName = shop?.name ?? "";
  }

  const rows = payload.items
    .filter((i) => i.item.trim().length > 1 && Number(i.rate) > 0)
    .map((i) => ({
      user_id: user.id,
      shop_id: shopId,
      item: i.item.trim().slice(0, 120),
      item_key: itemKey(i.item),
      unit: i.unit || "Nos",
      rate: Number(i.rate),
      seen_on: payload.seenOn || todayISO(),
      source: "scan",
    }));
  if (rows.length === 0) return { saved: 0, shopName };

  const { error } = await supabase.from("item_prices").insert(rows);
  if (error) throw error;

  revalidatePath("/shops");
  return { saved: rows.length, shopName };
}


// ---------- payments against a bill ----------

/**
 * Payments are the source of truth; the bill carries the sum so a list of
 * two hundred bills needs one query, not two hundred. Status follows the
 * money rather than being clicked: nothing can read "Paid" with no
 * payment behind it.
 */
async function syncPaymentState(userId: string, documentId: string) {
  const supabase = supabaseServer();
  const [{ data: doc }, { data: pays }] = await Promise.all([
    supabase
      .from("documents")
      .select("total, status")
      .eq("id", documentId)
      .eq("user_id", userId)
      .maybeSingle(),
    supabase.from("payments").select("amount").eq("document_id", documentId),
  ]);
  if (!doc) return;

  const received = sumPayments(pays ?? []);
  const state = derivePaymentState(Number(doc.total), received, doc.status as string);

  await supabase
    .from("documents")
    .update({ amount_received: state.received, status: state.status })
    .eq("id", documentId)
    .eq("user_id", userId);
}

export async function recordPayment(formData: FormData) {
  const { supabase, user } = await requireUser();
  const document_id = String(formData.get("document_id") ?? "");
  if (!document_id) redirect("/");

  const { data: doc } = await supabase
    .from("documents")
    .select("total, amount_received, type")
    .eq("id", document_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!doc) redirect("/");

  // "Received in full" fills in whatever is still outstanding, so the
  // common case is one tap and the arithmetic is never his to do.
  const outstanding = round2(Number(doc.total) - Number(doc.amount_received));
  const typed = Number(formData.get("amount")) || 0;
  const amount = formData.get("full") === "1" ? outstanding : typed;
  if (amount <= 0) redirect(`/documents/${document_id}`);

  const { error } = await supabase.from("payments").insert({
    user_id: user.id,
    document_id,
    paid_on: String(formData.get("paid_on") ?? "") || todayISO(),
    amount: round2(amount),
    method: String(formData.get("method") ?? "Cash"),
    notes: String(formData.get("notes") ?? "").trim(),
  });
  if (error) throw error;

  await syncPaymentState(user.id, document_id);
  revalidatePath("/");
  redirect(`/documents/${document_id}?saved=1`);
}

export async function deletePayment(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const document_id = String(formData.get("document_id") ?? "");
  const { error } = await supabase
    .from("payments")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;

  await syncPaymentState(user.id, document_id);
  revalidatePath("/");
  redirect(`/documents/${document_id}`);
}

// ---------- the working week ----------

/**
 * Tap a day to say he worked it, tap again to take it back.
 *
 * His men are on a daily wage and settle on Saturday, so a week is six
 * taps rather than six trips through a form. Taking a day back only
 * works when that day holds a single ordinary day's work — anything
 * longer, or a lump sum, is left alone and edited in the book below,
 * because silently deleting a ₹25,000 lump would be unforgivable.
 */
export async function markWorkedThisDay(formData: FormData) {
  const { supabase, user } = await requireUser();
  const worker_id = String(formData.get("worker_id") ?? "");
  const day = String(formData.get("day") ?? "");
  const week = String(formData.get("week") ?? "");
  if (!worker_id || !day) redirect("/labour");

  const back = String(formData.get("return_to") ?? "") ||
    `/labour/${worker_id}${week ? `?week=${week}` : ""}`;

  const [{ data: worker }] = await Promise.all([
    supabase
      .from("workers")
      .select("daily_rate")
      .eq("id", worker_id)
      .eq("user_id", user.id)
      .maybeSingle(),
  ]);
  if (!worker) redirect("/labour");

  const rate = Number(worker.daily_rate) || 0;
  if (rate <= 0) redirect(back); // no wage set yet — nothing to record

  // Job costing reads client_id and nothing else, and this form writes
  // almost every work row — so leaving it off is what kept labour out of
  // every margin the app shows. He ticks every customer the man worked
  // for; the day becomes one row per customer. None ticked stays one
  // untagged row: guessing would put a whole day's wage on a job that
  // saw a third of it.
  const { error } = await supabase
    .from("worker_entries")
    .insert(
      splitRows(formData, rate, 1).map((r) => ({
        user_id: user.id,
        worker_id,
        entry_date: day,
        kind: "work",
        rate,
        site_job: String(formData.get("site_job") ?? "").trim(),
        ...r,
      }))
    );
  if (error) throw error;

  revalidatePath(back);
  revalidatePath(`/labour/${worker_id}`);
  revalidatePath("/labour");
  redirect(back);
}

/**
 * The customers ticked on a day form, with what he typed against each
 * (`share_<client_id>`), turned into work rows by `splitDay`. A customer
 * whose share came to nothing is dropped — a ₹0 row on a job is noise.
 */
function splitRows(formData: FormData, amount: number, days: number) {
  const ids = Array.from(
    new Set(formData.getAll("client_id").map(String).filter(Boolean))
  );
  if (ids.length === 0) return [{ client_id: null, amount: round2(amount), days }];
  const typed = ids.map((id) => {
    const v = Number(String(formData.get(`share_${id}`) ?? "").replace(/[^\d.]/g, ""));
    return v > 0 ? v : null;
  });
  const parts = splitDay(amount, days, typed)
    .map((p, i) => ({ client_id: ids[i] as string | null, ...p }))
    .filter((p) => p.amount > 0 || amount === 0);
  return parts.length > 0 ? parts : [{ client_id: null, amount: round2(amount), days }];
}

/**
 * Say where an untagged day went. Most of his work rows were written
 * before a day could be split — 24 of 25 carry no customer — so this
 * takes one of them and replaces it with a row per customer, keeping its
 * amount and days exactly. The new rows go in before the old one comes
 * out, so a failure half way never loses a day's wage.
 */
export async function splitWorkEntry(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const back = String(formData.get("return_to") ?? "") || "/labour";

  const { data: row } = await supabase
    .from("worker_entries")
    .select("*")
    .eq("id", id)
    .eq("user_id", user.id)
    .eq("kind", "work")
    .maybeSingle();
  if (!row || formData.getAll("client_id").filter(Boolean).length === 0) redirect(back);

  const { error } = await supabase.from("worker_entries").insert(
    splitRows(formData, Number(row.amount), Number(row.days)).map((r) => ({
      user_id: user.id,
      worker_id: row.worker_id,
      entry_date: row.entry_date,
      kind: "work",
      rate: row.rate,
      site_job: row.site_job,
      paid_via: row.paid_via,
      notes: row.notes,
      ...r,
    }))
  );
  if (error) throw error;
  const { error: delError } = await supabase
    .from("worker_entries")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);
  if (delError) throw delError;

  revalidatePath(back);
  revalidatePath(`/labour/${row.worker_id}`);
  revalidatePath("/labour");
  redirect(`${back}?saved=1`);
}

/** Settle the week: one payment for what is left after any advances. */
export async function payWeek(formData: FormData) {
  const { supabase, user } = await requireUser();
  const worker_id = String(formData.get("worker_id") ?? "");
  const amount = Number(formData.get("amount")) || 0;
  const paid_on = String(formData.get("paid_on") ?? "");
  const week = String(formData.get("week") ?? "");
  if (!worker_id || amount <= 0) redirect(`/labour/${worker_id}`);

  const { error } = await supabase.from("worker_entries").insert({
    user_id: user.id,
    worker_id,
    entry_date: paid_on || todayISO(),
    kind: "payment",
    amount: round2(amount),
    paid_via: "Cash",
    notes: week ? `Week of ${week}` : "",
  });
  if (error) throw error;

  revalidatePath(`/labour/${worker_id}`);
  revalidatePath("/labour");
  redirect(`/labour/${worker_id}?saved=1${week ? `&week=${week}` : ""}`);
}

// ---------- shop checklists ----------

/** Copy a section template into a fresh list he can put quantities on. */
export async function createFromTemplate(formData: FormData) {
  const { supabase, user } = await requireUser();
  const template_id = String(formData.get("template_id") ?? "");
  if (!template_id) redirect("/checklists");

  const [{ data: template }, { data: items }] = await Promise.all([
    supabase
      .from("checklists")
      .select("name")
      .eq("id", template_id)
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("checklist_items")
      .select("description, unit, position")
      .eq("checklist_id", template_id)
      .order("position"),
  ]);
  if (!template) redirect("/checklists");

  const { data: list, error } = await supabase
    .from("checklists")
    .insert({
      user_id: user.id,
      name: template.name,
      is_template: false,
      client_id: String(formData.get("client_id") ?? "") || null,
      site_job: String(formData.get("site_job") ?? "").trim(),
    })
    .select("id")
    .single();
  if (error) throw error;

  if (items && items.length > 0) {
    const { error: e2 } = await supabase.from("checklist_items").insert(
      items.map((i) => ({
        user_id: user.id,
        checklist_id: list.id,
        description: i.description,
        unit: i.unit,
        qty: 0,
        by_client: false,
        position: i.position,
      }))
    );
    if (e2) throw e2;
  }

  revalidatePath("/checklists");
  redirect(`/checklists/${list.id}`);
}

/**
 * One save for the whole list: a quantity per row, and a tick on the rows
 * the client is buying himself. Rows left at zero are simply not wanted
 * this time — they stay on the list so he can see what he decided against.
 */
export async function saveChecklist(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  if (!id) redirect("/checklists");

  const { error } = await supabase
    .from("checklists")
    .update({
      name: String(formData.get("name") ?? "").trim() || "List",
      client_id: String(formData.get("client_id") ?? "") || null,
      site_job: String(formData.get("site_job") ?? "").trim(),
      list_date: String(formData.get("list_date") ?? "") || todayISO(),
      notes: String(formData.get("notes") ?? "").trim(),
    })
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;

  // Every row comes back as qty_<id> and, when ticked, client_<id>.
  const updates: { id: string; qty: number; by_client: boolean }[] = [];
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("qty_")) continue;
    const itemId = key.slice(4);
    updates.push({
      id: itemId,
      qty: Math.max(0, Number(value) || 0),
      by_client: formData.get(`client_${itemId}`) === "on",
    });
  }
  for (const u of updates) {
    await supabase
      .from("checklist_items")
      .update({ qty: u.qty, by_client: u.by_client })
      .eq("id", u.id)
      .eq("user_id", user.id);
  }

  revalidatePath(`/checklists/${id}`);
  redirect(`/checklists/${id}?saved=1`);
}

/** A one-off item the template did not know about. */
export async function addChecklistItem(formData: FormData) {
  const { supabase, user } = await requireUser();
  const checklist_id = String(formData.get("checklist_id") ?? "");
  const description = String(formData.get("description") ?? "").trim();
  if (!checklist_id || !description) redirect(`/checklists/${checklist_id}`);

  const { count } = await supabase
    .from("checklist_items")
    .select("id", { count: "exact", head: true })
    .eq("checklist_id", checklist_id);

  const { error } = await supabase.from("checklist_items").insert({
    user_id: user.id,
    checklist_id,
    description,
    unit: String(formData.get("unit") ?? "Nos"),
    qty: Number(formData.get("qty")) || 0,
    position: (count ?? 0) + 1,
  });
  if (error) throw error;
  revalidatePath(`/checklists/${checklist_id}`);
  redirect(`/checklists/${checklist_id}?saved=1`);
}

export async function deleteChecklistItem(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const checklist_id = String(formData.get("checklist_id") ?? "");
  const { error } = await supabase
    .from("checklist_items")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) throw error;
  revalidatePath(`/checklists/${checklist_id}`);
  redirect(`/checklists/${checklist_id}`);
}

export async function deleteChecklist(formData: FormData) {
  const { supabase, user } = await requireUser();
  const id = String(formData.get("id") ?? "");
  const { error } = await supabase.from("checklists").delete().eq("id", id).eq("user_id", user.id);
  if (error) throw error;
  revalidatePath("/checklists");
  redirect("/checklists");
}
