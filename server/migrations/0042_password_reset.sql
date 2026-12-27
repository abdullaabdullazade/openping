-- Set while the password is a temporary one from an administrator: signing in
-- with it asks for a new one, and it stops working at this time (ms).
ALTER TABLE users ADD COLUMN temp_password_until BIGINT;
