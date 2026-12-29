-- The hourly prune deletes invocations by start time. Without this index it
-- scanned the whole table and held up the host for seconds each time.
CREATE INDEX invocations_started_at ON invocations (started_at);
