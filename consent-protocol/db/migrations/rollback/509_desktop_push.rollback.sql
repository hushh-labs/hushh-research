DELETE FROM user_push_installations WHERE platform='desktop';
DROP TRIGGER IF EXISTS push_desktop_inbox_cleared ON user_push_installations;
DROP FUNCTION IF EXISTS clear_desktop_push_inbox();
DROP TABLE IF EXISTS desktop_push_inbox;
ALTER TABLE user_push_installations DROP CONSTRAINT IF EXISTS user_push_installations_platform_check;
ALTER TABLE user_push_installations ADD CONSTRAINT user_push_installations_platform_check
 CHECK (platform IN ('web','ios','android'));
