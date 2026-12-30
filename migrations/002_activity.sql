-- Up Migration
-- Last time a machine was really used: a login through the jump host, processor time or network traffic. For the sleep of unused machines.
ALTER TABLE rentals ADD COLUMN active_at timestamptz;

-- Down Migration
ALTER TABLE rentals DROP COLUMN active_at;
