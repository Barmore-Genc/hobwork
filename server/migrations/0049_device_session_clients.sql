-- A hob app (one hob as its own iPhone app, `apple/HobApp`) signs its web view in
-- with the device the Hobwork app paired. Each app on the device keeps its own
-- web session: NULL is the Hobwork app, otherwise the hob the app shows. A new
-- sign-in replaces only the session of the same app.
ALTER TABLE sessions ADD COLUMN device_client TEXT;
ALTER TABLE device_sign_in_links ADD COLUMN client TEXT;
