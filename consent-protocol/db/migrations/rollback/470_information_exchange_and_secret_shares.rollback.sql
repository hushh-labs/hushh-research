-- Rollback 470_information_exchange_and_secret_shares.sql
DROP TABLE IF EXISTS public.information_exchange_secret_share_audit;
DROP TABLE IF EXISTS public.information_exchange_secret_shares;
DROP TABLE IF EXISTS public.information_exchange_envelopes;
