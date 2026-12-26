"""Shared state keys for one private-agent turn."""

STATE_USER_ID = "hussh:user_id"
STATE_PENDING_DIRECTIVE = "hussh:pending_directive"
STATE_GMAIL_TODO_REVIEW = f"{STATE_PENDING_DIRECTIVE}:gmail_mailbox:todo"
STATE_VOICE_CONTEXT = "hussh:voice_context"

# This run's long-term memory is the app's one memory.md. The pod's own Wiki and
# saved chat memory stay out of the request and are not written.
STATE_SINGLE_MEMORY = "temp:hussh:single_memory"

# Volatile per-turn owner-projected Goals and Tasks summary read from the pod's
# encrypted commit log so interactive and compound turns see saved target dates.
STATE_GOALS_GROUNDING = "temp:hussh:goals_grounding"
