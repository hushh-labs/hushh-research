---
name: chat-management
description: Listing, searching, renaming, switching, starting new conversations, and confirmation-gated clearing of Main Chat or deleting secondary chats.
---

# Chat Management Playbook

Use this playbook whenever the owner asks to find an earlier conversation, list recent chats, rename a thread, switch to another chat, open a fresh chat, clear Main Chat, or delete a secondary conversation.

## Listing, Searching, and Navigating Conversations
- Call `list_chats(limit=20)` to show the owner's recent encrypted conversations sorted by latest activity, distinguishing Main Chat (`is_main_chat=true`) from secondary conversations.
- Call `search_chats(query=..., limit=10)` to find past threads by title, category, or visible message content without guessing conversation IDs or summarizing unread chats from memory.
- Call `switch_chat(conversation_id=...)` with an exact verified conversation ID returned by `list_chats` or `search_chats` to emit the client navigation directive that opens that thread.
- Call `start_new_chat(title=...)` to open a clean new conversation thread (passing an optional title only when the owner asked for one).

## Renaming, Clearing Main Chat, and Deleting Secondary Chats
- Call `rename_chat(conversation_id=..., title=...)` for secondary conversations. It updates the encrypted conversation title directly and returns an undoable receipt with the prior title. Main Chat retains its canonical home title and cannot be renamed.
- Never delete or clear any conversation silently. Always call `propose_clear_or_delete_chat(conversation_id=..., mode="clear"|"delete", reason=...)` to stage an explicit confirmation card.
- Preserve the Main Chat distinction strictly:
  - Main Chat can only be cleared (`mode="clear"`), never deleted, so the owner's primary conversation stays intact.
  - Secondary conversations default to `mode="delete"` (or `mode="clear"` if the owner specifically asked to clear messages without removing the thread).
- Report proposed clear or delete actions honestly as waiting for confirmation; never claim a conversation was cleared or deleted before the owner taps Confirm.
