"""Shared state keys for one private-agent turn."""

STATE_USER_ID = "hussh:user_id"
STATE_PENDING_DIRECTIVE = "hussh:pending_directive"
STATE_GMAIL_TODO_REVIEW = f"{STATE_PENDING_DIRECTIVE}:gmail_mailbox:todo"
STATE_VOICE_CONTEXT = "hussh:voice_context"
