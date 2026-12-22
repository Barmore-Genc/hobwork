-- Live Activities of a hob's own app. The relay's ID of that app's push-to-start
-- token, registered under its grant, and which app runs a card on a device.
ALTER TABLE device_app_pushes ADD COLUMN live_activity_start_token TEXT;
-- The hob whose own app runs the card; NULL for the Hobwork app.
ALTER TABLE live_activity_devices ADD COLUMN app TEXT;
