-- The app a registration is for: the bundle ID of a hob's own app
-- (`<HOBWORK_RELAY_APP_PREFIX><hob>`), or NULL for the Hobwork app. Its pushes
-- go to that app's APNs topic, and App Attest checks that app's ID.
ALTER TABLE registrations ADD COLUMN app TEXT;
