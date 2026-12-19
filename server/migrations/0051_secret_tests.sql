-- A secret can have a check address (https, one of its hosts) the host sends one
-- request to with the secret, and the newest result of that check.
ALTER TABLE secrets ADD COLUMN test_url TEXT;
ALTER TABLE secrets ADD COLUMN last_tested_at TEXT;
ALTER TABLE secrets ADD COLUMN last_test_result TEXT;
ALTER TABLE secrets ADD COLUMN last_test_message TEXT;
