-- A hob's own iPhone app (`apple/HobApp`) on a device: its relay grant and its
-- X25519 key for this host. The hob's notifications go to it instead of the
-- Hobwork app on that device.
CREATE TABLE device_app_pushes (
  device_id INTEGER NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  -- The hob the app shows.
  app TEXT NOT NULL,
  push_grant TEXT NOT NULL,
  push_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (device_id, app)
) STRICT;
