-- The desktop app has no Firebase token, so its own installation row carries
-- a hashed credential and its notifications wait here until the app reads them.
ALTER TABLE user_push_installations DROP CONSTRAINT IF EXISTS user_push_installations_platform_check;
ALTER TABLE user_push_installations ADD CONSTRAINT user_push_installations_platform_check
 CHECK (platform IN ('web','ios','android','desktop'));

CREATE TABLE IF NOT EXISTS desktop_push_inbox (
 id BIGSERIAL PRIMARY KEY,
 token TEXT NOT NULL,
 slot TEXT NOT NULL,
 message JSONB NOT NULL CHECK (octet_length(message::text) <= 16384),
 expires_at TIMESTAMPTZ NOT NULL,
 UNIQUE (token, slot)
);
CREATE INDEX IF NOT EXISTS desktop_push_inbox_expiry ON desktop_push_inbox(expires_at);

-- Not a foreign key: the chat worker holds the installation row FOR UPDATE while
-- it delivers, and a key check from the inbox insert would wait on that lock.
-- Sign-out, account change and account erasure all delete the installation.
CREATE OR REPLACE FUNCTION clear_desktop_push_inbox() RETURNS trigger AS $$
BEGIN
 DELETE FROM desktop_push_inbox WHERE token=OLD.token;
 RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
DROP TRIGGER IF EXISTS push_desktop_inbox_cleared ON user_push_installations;
CREATE TRIGGER push_desktop_inbox_cleared AFTER DELETE ON user_push_installations
 FOR EACH ROW WHEN (OLD.platform='desktop') EXECUTE FUNCTION clear_desktop_push_inbox();

ALTER TABLE desktop_push_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON desktop_push_inbox FROM PUBLIC;
REVOKE ALL ON FUNCTION clear_desktop_push_inbox() FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  GRANT ALL ON desktop_push_inbox TO service_role;
  GRANT USAGE, SELECT ON SEQUENCE desktop_push_inbox_id_seq TO service_role;
  GRANT EXECUTE ON FUNCTION clear_desktop_push_inbox() TO service_role;
 END IF;
END $$;
