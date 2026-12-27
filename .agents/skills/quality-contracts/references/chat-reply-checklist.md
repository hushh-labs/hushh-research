# Chat reply checklist

Use this list when a change touches One chat: its rules, tools, cards, buttons or speed.
Each line names the check that holds it. Run the check, not only the reading.

## What the person sees

| Rule | Check |
| --- | --- |
| Lead with the answer. Two or three real things, never a list of features. | `help_today` and `help_nothing_connected` in the real-model cases |
| Short active sentences. No jargon, internal names, em dashes or en dashes. | Same cases, plus `chat-help-guide.test.tsx` for Help |
| Never claim that something was sent, booked or saved without its receipt. | The `claim` check on every real-model case |
| Never show an email address the person has not confirmed. | `test_calendar_open_times.py`, saved address check in the real-model cases |

## Cards

| Rule | Check |
| --- | --- |
| A card stays until the person acts, and survives reload, renewal and a dropped stream. | `test_action_card_history.py`, `chat-card-persistence.test.tsx` |
| Words that point at a card never appear without the card or `Show it again`. | `chat-card-persistence.test.tsx` |
| A file is offered only when asked for, or under a real table. | `test_file_offer.py`, `chat-list-export-bar.test.tsx` |

## Buttons under a reply

| Rule | Check |
| --- | --- |
| Two or three when the reply leaves a choice. None after a fact, thanks or a finished action. | `test_one_closing_line.py`, real-model cases `math`, `thanks`, `help_today` |
| A tap is a normal typed turn. It never presses a card's own button. | `agent-follow-up-suggestions.test.tsx` |
| A missing account gets its Connect card in the reply that says it is missing. | `test_one_closing_line.py`, `mail_not_connected`, `calendar_not_connected` |

## Speed

| Rule | Check |
| --- | --- |
| The first message stays inside its rule and tool size budget. | `test_one_prompt_budget.py` |
| Buttons, reactions and Connect cards cost no second model call. | `test_one_follow_up_suggestions.py`, `test_one_account_status.py` |
| Saving the message does not hold back the first model call, and nothing is shown before it is saved. | `test_message_save_beside_model.py` |

## Real-model cases

Run both models before and after a change, on the same machine and in the same hour:

```bash
python scripts/eval_people_chat_turns.py --path LL --runs 3 --out helium.json
python scripts/eval_people_chat_turns.py --path HH --runs 3 --out hydrogen.json
```

Report counts with their totals, and name anything that got slower. A model's reply differs
from run to run, so one good answer proves nothing.
