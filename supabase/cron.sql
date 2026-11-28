-- Daily watchlist check. Run once in Supabase → SQL Editor AFTER deploying the scan-watchlist function.
-- Replace the two placeholders first:
--   YOUR-PROJECT-REF   → from your project URL (https://YOUR-PROJECT-REF.supabase.co)
--   YOUR-CRON-SECRET   → the same value you set with: npx supabase secrets set CRON_SECRET=...
-- Safe to re-run (it replaces the previous schedule and secret).

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Keep the secret in Supabase Vault, not in the job text.
do $$
declare sid uuid := (select id from vault.secrets where name = 'watchlist_cron_secret');
begin
  if sid is null then perform vault.create_secret('YOUR-CRON-SECRET', 'watchlist_cron_secret');
  else perform vault.update_secret(sid, 'YOUR-CRON-SECRET');
  end if;
end $$;

-- 11:17 UTC = 6:17 in Toronto (winter). Cron format: minute hour day month weekday.
select cron.unschedule('scan-watchlist-daily') where exists (select 1 from cron.job where jobname = 'scan-watchlist-daily');
select cron.schedule('scan-watchlist-daily', '17 11 * * *', $$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/scan-watchlist',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'watchlist_cron_secret')),
    body := '{"action":"scan"}'::jsonb,
    timeout_milliseconds := 120000);
$$);

-- Check it ran (the next day): select status_code, content from net._http_response order by created desc limit 5;
