-- Daily watchlist check. Run once in Supabase → SQL Editor AFTER deploying the scan-watchlist function.
-- Replace YOUR-PROJECT-REF (from https://YOUR-PROJECT-REF.supabase.co). Safe to re-run.
--
-- The secret that proves a request comes from this job is generated here and stays in Vault:
-- the cron job reads it to send it, and the Edge Function reads it (service role only) to check it.

create extension if not exists pg_cron;
create extension if not exists pg_net schema extensions;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'watchlist_cron_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'watchlist_cron_secret');
  end if;
end $$;

create or replace function public.watchlist_cron_secret() returns text
language sql security definer set search_path = '' stable as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'watchlist_cron_secret';
$$;
revoke all on function public.watchlist_cron_secret() from public, anon, authenticated;
grant execute on function public.watchlist_cron_secret() to service_role;

-- 11:17 UTC = 6:17 in Toronto (winter). Cron format: minute hour day month weekday.
select cron.unschedule('scan-watchlist-daily') where exists (select 1 from cron.job where jobname = 'scan-watchlist-daily');
select cron.schedule('scan-watchlist-daily', '17 11 * * *', $$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/scan-watchlist',
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', public.watchlist_cron_secret()),
    body := '{"action":"scan"}'::jsonb,
    timeout_milliseconds := 120000);
$$);

-- Job search + AI scoring, 15 minutes later so new watchlist jobs get scored in the same morning.
select cron.unschedule('job-search-daily') where exists (select 1 from cron.job where jobname = 'job-search-daily');
select cron.schedule('job-search-daily', '32 11 * * *', $$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/job-search',
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', public.watchlist_cron_secret()),
    body := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 300000);
$$);

-- Check it ran (the next day): select status_code, content from net._http_response order by created desc limit 5;
