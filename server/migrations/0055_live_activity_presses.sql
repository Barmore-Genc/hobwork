-- Presses of a Live Activity button already run, so one a device sends again
-- after losing the answer does not run twice. Kept for a day.
CREATE TABLE live_activity_presses (
  device_id INTEGER NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  press TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, press)
) STRICT;
