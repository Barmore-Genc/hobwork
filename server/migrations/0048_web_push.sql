-- A hob's home screen icon that shows the hob's own notifications (Web Push).
-- They then go to the icon instead of the Hobwork app on device_id, the
-- device the icon is on.
CREATE TABLE web_push_subscriptions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  -- The Hobwork session the icon was signed in with, so signing out ends it.
  -- No foreign key: a session that only expired leaves the icon's
  -- notifications on.
  session_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  -- Notifications since the icon was last opened, for the number on it.
  unread INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, device_id)
) STRICT;

CREATE INDEX web_push_subscriptions_device_id ON web_push_subscriptions (device_id);
CREATE INDEX web_push_subscriptions_session_id ON web_push_subscriptions (session_id);
