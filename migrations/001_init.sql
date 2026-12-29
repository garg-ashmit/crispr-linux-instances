-- Up Migration
-- Database "linux_instances". The machines live in Incus; this holds what must outlive them.

-- One row per rental, for ever: last announced state, network address, and the tombstone (state 'deleted').
CREATE TABLE rentals (
  rental_id   uuid PRIMARY KEY,
  owner_sub   uuid NOT NULL,
  state       text NOT NULL CHECK (state IN ('pending', 'running', 'suspended', 'failed', 'deleted')),
  reason      text NOT NULL,
  -- Address on the student bridge. Ours to give: a student can claim any address inside the machine.
  address     inet,
  -- Set when DELETE arrives. The reconcile loop finishes the work if it was interrupted.
  deleting_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rentals_address_idx ON rentals (address) WHERE address IS NOT NULL;
CREATE INDEX rentals_open_idx ON rentals (rental_id) WHERE state <> 'deleted';

CREATE TABLE outbox (
  n          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id         uuid NOT NULL UNIQUE,
  type       text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (n) WHERE sent_at IS NULL;

CREATE TABLE exports (
  id         uuid PRIMARY KEY,
  rental_id  uuid NOT NULL,
  owner_sub  uuid NOT NULL,
  state      text NOT NULL CHECK (state IN ('running', 'ready', 'failed')),
  message    text NOT NULL,
  object_key text NOT NULL,
  bytes      bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX exports_one_running_idx ON exports (rental_id) WHERE state = 'running';

-- Last cumulative Incus counters of each RUNNING machine; samples store the difference. boot tells two starts apart.
CREATE TABLE usage_counters (
  rental_id  uuid PRIMARY KEY,
  boot       text NOT NULL,
  cpu_ns     numeric NOT NULL,
  tx_bytes   numeric NOT NULL,
  tx_packets numeric NOT NULL,
  rx_packets numeric NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_samples (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id           uuid NOT NULL,
  owner_sub           uuid NOT NULL,
  period_end          timestamptz NOT NULL,
  seconds_running     double precision NOT NULL,
  cpu_seconds         double precision NOT NULL,
  memory_byte_seconds double precision NOT NULL,
  storage_bytes       bigint NOT NULL,
  egress_bytes        bigint NOT NULL,
  -- For abuse detection only: a scanner sends many packets and gets few back.
  tx_packets          bigint NOT NULL,
  rx_packets          bigint NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_samples_period_idx ON usage_samples (period_end);
CREATE INDEX usage_samples_rental_idx ON usage_samples (rental_id, period_end DESC);

-- Down Migration
DROP TABLE usage_samples, usage_counters, exports, outbox, rentals;
