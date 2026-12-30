-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Authoritative single-owner lease registry for multi-replica Sandbox Edge Gateways.
-- Additive and idempotent: unlocks 3+ concurrent gateway replicas with monotonic
-- generation fencing, deterministic claim naming, and crash-recovery hydration.

CREATE TABLE IF NOT EXISTS public.sandbox_owner_leases (
  hushh_id TEXT PRIMARY KEY,
  generation BIGINT NOT NULL DEFAULT 1,
  lease_id TEXT NOT NULL,
  claim_name TEXT NOT NULL,
  sandbox_name TEXT NOT NULL DEFAULT '',
  pod_ip TEXT NOT NULL DEFAULT '',
  pod_port INTEGER NOT NULL DEFAULT 8080,
  pod_key_id TEXT NOT NULL DEFAULT '',
  pod_public_key TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  gateway_instance_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  claim_expires_at TIMESTAMPTZ,
  surrogate_expires_at TIMESTAMPTZ,
  idle_timeout_seconds INTEGER NOT NULL DEFAULT 600,
  claim_uid TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT sandbox_owner_leases_owner_id_format
    CHECK (hushh_id ~ '^[a-zA-Z0-9_-]{1,128}$'),
  CONSTRAINT sandbox_owner_leases_generation_positive
    CHECK (generation >= 1),
  CONSTRAINT sandbox_owner_leases_identity_nonempty
    CHECK (
      btrim(lease_id) <> ''
      AND btrim(claim_name) <> ''
      AND btrim(gateway_instance_id) <> ''
    ),
  CONSTRAINT sandbox_owner_leases_port_range
    CHECK (pod_port BETWEEN 1 AND 65535),
  CONSTRAINT sandbox_owner_leases_state_check
    CHECK (state IN ('claiming', 'active', 'retiring', 'released')),
  CONSTRAINT sandbox_owner_leases_active_endpoint_check
    CHECK (
      state <> 'active'
      OR (btrim(pod_ip) <> '' AND btrim(sandbox_name) <> '')
    ),
  CONSTRAINT sandbox_owner_leases_idle_timeout_positive
    CHECK (idle_timeout_seconds >= 1),
  CONSTRAINT sandbox_owner_leases_expires_order
    CHECK (expires_at >= claimed_at)
);

-- Prevent two owners from ever referencing the same live Kubernetes SandboxClaim.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_owner_leases_live_claim_name
  ON public.sandbox_owner_leases (claim_name)
  WHERE state IN ('claiming', 'active', 'retiring');

-- Fast sweep for crash-recovery hydration and stale-lease expiration scans.
CREATE INDEX IF NOT EXISTS idx_sandbox_owner_leases_state_expires
  ON public.sandbox_owner_leases (state, expires_at)
  WHERE state IN ('claiming', 'active', 'retiring');

-- Fast lookup of leases currently assigned to a given gateway replica.
CREATE INDEX IF NOT EXISTS idx_sandbox_owner_leases_gateway_live
  ON public.sandbox_owner_leases (gateway_instance_id, state)
  WHERE state IN ('claiming', 'active', 'retiring');

-- Database-level monotonic fencing guard: generation can never regress and
-- identity fields (lease_id, claim_name) can never change without incrementing
-- generation via an atomic takeover.
CREATE OR REPLACE FUNCTION public.guard_sandbox_owner_lease_generation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
BEGIN
  IF NEW.generation < OLD.generation THEN
    RAISE EXCEPTION
      'sandbox_owner_leases generation regression for %: % -> %',
      OLD.hushh_id, OLD.generation, NEW.generation
      USING ERRCODE = '40001';
  END IF;

  IF NEW.generation = OLD.generation THEN
    IF NEW.lease_id IS DISTINCT FROM OLD.lease_id
       OR NEW.claim_name IS DISTINCT FROM OLD.claim_name THEN
      RAISE EXCEPTION
        'sandbox_owner_leases identity change requires generation increment for % (gen=%)',
        OLD.hushh_id, OLD.generation
        USING ERRCODE = '40001';
    END IF;
    IF OLD.state = 'released' AND NEW.state <> 'released' THEN
      RAISE EXCEPTION
        'sandbox_owner_leases cannot reactivate released generation % for %',
        OLD.generation, OLD.hushh_id
        USING ERRCODE = '40001';
    END IF;
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$guard$;

DROP TRIGGER IF EXISTS trg_guard_sandbox_owner_lease_generation
  ON public.sandbox_owner_leases;

CREATE TRIGGER trg_guard_sandbox_owner_lease_generation
  BEFORE UPDATE ON public.sandbox_owner_leases
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_sandbox_owner_lease_generation();

ALTER TABLE public.sandbox_owner_leases ENABLE ROW LEVEL SECURITY;
