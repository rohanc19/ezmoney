-- =============================================================
-- EzMoney 0013 — when he last chased each customer.
--
-- The Remind button on a customer opens WhatsApp with what is still
-- owed. This records when he last pressed it, so Home can tell a
-- customer he chased yesterday from one nobody has asked in a month —
-- the waiting days alone cannot.
--
-- Additive and idempotent. Run on BOTH databases (his and the demo's)
-- before pushing the code that reads it.
-- =============================================================

alter table public.clients
  add column if not exists last_reminded_at timestamptz;

select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'clients'
      and column_name = 'last_reminded_at') = 1 as clients_last_reminded_at;
