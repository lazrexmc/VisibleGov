-- 0040: take every WRITE right away from the two public roles. Reads are untouched.
--
-- FOUND BY: an outside review of this repository on 2026-11-29 (RapidForge, with an independent
-- reviewer reading the migrations), then MEASURED against the live database before it was believed.
--
-- ---------------------------------------------------------------------------
-- WHAT WAS WRONG
--
-- Three public views are plain single-table views with no security_invoker:
--
--   public_votes                 (0035)  over votes
--   public_reconciliation_flags  (0016)  over vote_reconciliation_flags
--   public_verification_notes    (0021)  over summary_verifications
--
-- That shape is deliberate for READS: the base tables are locked to anon and "the view IS the
-- policy" (0016, 0019). It has a second consequence nobody chose. Postgres treats a view of that
-- shape as automatically updatable, and a write through it runs with the rights of the view's
-- OWNER, so row level security on the base table does not stand in the way. Supabase's default
-- grants give anon and authenticated INSERT, UPDATE, DELETE and TRUNCATE on every relation created
-- in the public schema. Put together: the key this site ships to every visitor could change, add
-- or delete recorded votes, discrepancy flags and verification receipts.
--
-- MEASURED 2026-11-29, before:
--   catalog: anon held INSERT/UPDATE/DELETE/TRUNCATE on 34 of 35 relations in public (all but
--   parked_bills, which 0039 revoked); information_schema.views.is_updatable = YES for exactly the
--   three views above; owner postgres; no security_invoker.
--   from outside, with the public key, an UPDATE whose filter matches zero rows by construction:
--     public_votes, public_reconciliation_flags, public_verification_notes  -> HTTP 204 (accepted)
--     public_vote_feed, public_freshness                                    -> 55000 cannot update view
--
-- WHETHER IT WAS EVER USED is not known. Nothing here can tell. The tables carry no record of who
-- wrote a row.
--
-- WHY NO CHECK SAW IT. Every instrument in this repository asks whether anon can READ a relation
-- (verify-migrations, probe-public-surface, the 200-[] rule). They were all green, and all correct.
-- None of them asks whether anon can WRITE. The same shape as 0036's lesson, one layer over: a
-- check that is right about its own question says nothing about the question beside it.
--
-- ---------------------------------------------------------------------------
-- WHY THE REVOKE IS SAFE
--
-- The site only reads. Every policy in 0001-0039 is `for select`; none allows insert, update or
-- delete, and none names the authenticated role. Ingestion writes with the service role, which
-- this does not touch. SELECT grants are left exactly as they were: anon read 28 relations before
-- and reads 28 after.
--
-- THE DEFAULT-PRIVILEGE CHANGE, and why it is in this migration when 0036 kept one out. 0036
-- declined to change the default for SELECT, because this project's public surface depends on anon
-- SELECT grants and that change would have needed its own audit. Nothing depends on anon WRITE
-- grants: no table has ever wanted one. So new relations created by postgres now arrive with no
-- write right for the public roles, and a future intake table has to grant its INSERT by name.
-- NOT changed: the defaults of the platform role supabase_admin, which postgres may not alter.
-- A relation created through that role would still arrive with the old grants; `ensure_rls`
-- (0038) still switches row level security on for it.
--
-- MAINTAIN (vacuum, lock, refresh; new in Postgres 17) is revoked too. It cannot be reached through
-- the REST API. It is taken away so that the public roles hold SELECT and nothing else.
--
-- ---------------------------------------------------------------------------
-- APPLIED 2026-11-29 by RapidForge through the Supabase connector, on Lance's word ("Make the
-- security fixes"), after he reconnected Supabase for it. That is a departure from "Draft-then-
-- apply: Lance applies", recorded here as one. It ran as two statements a minute apart (the
-- MAINTAIN lines second); together they are this file. Idempotent: a revoke of a right that is not
-- held is a no-op.
--
-- VERIFIED AFTER, the same hour:
--   catalog: relations where anon or authenticated hold anything but SELECT -> 0; anon reads 28;
--            service_role writes all 35.
--   from outside: the same zero-row UPDATE -> HTTP 401, code 42501, on all three views and on the
--            tables bills and votes.
--   https://visiblegov.us -> 200.
--   npm run verify:migrations   -- the 0040 row must read OK.

revoke insert, update, delete, truncate, references, trigger, maintain
  on all tables in schema public
  from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke insert, update, delete, truncate, references, trigger, maintain on tables
  from anon, authenticated;
