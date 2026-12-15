-- Feature rollback is enabled=false, never destruction of retained preferences.
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM feed_attention_case_state)
     OR EXISTS(SELECT 1 FROM feed_attention_preferences)
     OR EXISTS(SELECT 1 FROM feed_attention_activations)
     OR EXISTS(SELECT 1 FROM feed_attention_runtime WHERE enabled) THEN
    RAISE EXCEPTION 'feed_attention_contains_state_disable_switch_and_retain_tables';
  END IF;
END $$;
DROP TABLE IF EXISTS feed_attention_preferences;
DROP TABLE IF EXISTS feed_attention_case_state;
DROP TABLE IF EXISTS feed_attention_activations;
DROP TABLE IF EXISTS feed_attention_runtime;
