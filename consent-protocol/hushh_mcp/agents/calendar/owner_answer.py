"""Whether a short reply answers the question One just asked about a Calendar guest.

Who the owner adds, leaves out or picks is read by ``participant_intake`` and quoted
from the owner. This module only reads a plain yes or no, a card being called off, and
which numbered choice a quoted pick means. Unrecognised wording is not consent: the
guest stays and One asks once more.
"""

from __future__ import annotations

import re
import unicodedata


def _phrase(*alternatives: str) -> re.Pattern[str]:
    """Whole words in ``_plain`` text. Spaces bound them, so Indic marks stay in the word."""
    return re.compile(rf"(?<!\S)(?:{'|'.join(alternatives)})(?!\S)")


_YES = _phrase(
    "yes|y|yep|yeah|yup|ya|ok|okay|sure|confirm|confirmed|correct|agreed|approved?",
    "go ahead|do it|sounds good|go for it|please do",
    "haan|haa|hanji|ji|theek|thik|bilkul|si|oui|हाँ|हां|जी|ठीक",
)
_NO = _phrase("no|nope|nah|not|dont|do not|never|wait|stop|nahi|nahin|mat|नहीं|मत")
_KEEP = _phrase("keep|kept|include|included|stays?|everyone|everybody|same|rakho|sabko|रखो|सबको")
_SEPARATE = _phrase("separate|another|new|different|second|alag|अलग")
_ORDINALS = (
    ("first", "1st", "pehla", "pehle", "पहला"),
    ("second", "2nd", "dusra", "doosra", "दूसरा"),
    ("third", "3rd", "teesra", "तीसरा"),
    ("fourth", "4th", "chautha"),
    ("fifth", "5th", "paanchva"),
)
_WITHDRAW = re.compile(
    r"(?:no )?(?:please )?(?:cancel|scrap|discard|forget|reject|decline|drop)"
    r"(?: (?:it|that|this|(?:it|that|this|the) (?:card|review|proposal|draft)))?(?: please)?"
    r"|(?:no )?(?:dont|do not) (?:book|schedule|create|send|add|confirm)(?: (?:it|that|this))?"
    r"|(?:no )?never ?mind|cancel (?:karo|kar do)|rehne do"
)
# These can also answer some other question or name some other event, so they
# withdraw a card only as the reply right after it.
_WITHDRAW_NEXT = re.compile(
    r"no|nope|nah|no thanks|stop|(?:no )?(?:please )?cancel (?:the|this|that) "
    r"(?:meeting|event|booking|invite)|nahi|nahin|नहीं"
)


def _plain(text: str) -> str:
    """Casefolded words. Letters, digits, their marks and ``@`` stay; the rest separates."""
    folded = unicodedata.normalize("NFKC", text).casefold().replace("'", "").replace("’", "")
    kept = (c if c == "@" or unicodedata.category(c)[0] in "LNM" else " " for c in folded)
    return " ".join("".join(kept).split())


def accepts(text: str) -> bool:
    """An explicit yes with nothing taking it back."""
    plain = _plain(text)
    return bool(_YES.search(plain)) and not _NO.search(plain)


def agrees_to_remove(text: str) -> bool:
    """A yes to "leave them out?" that keeps nobody and gives no address instead."""
    plain = _plain(text)
    return accepts(text) and not _KEEP.search(plain) and "@" not in plain


def sets_aside(text: str, *, just_asked: bool) -> bool:
    """Whether the owner agrees to leave an unfinished meeting for a separate one."""
    plain = _plain(text)
    return (
        just_asked
        and not _KEEP.search(plain)
        and bool(accepts(text) or (_SEPARATE.search(plain) and not _NO.search(plain)))
    )


def starts_another(text: str) -> bool:
    """Whether the owner asks for one more meeting, not a change to this one."""
    plain = _plain(text)
    return bool(_SEPARATE.search(plain) or "also" in plain.split()) and "same" not in plain.split()


def holds(text: str) -> bool:
    """Whether the message refuses a change or keeps people in."""
    plain = _plain(text)
    return bool(_NO.search(plain) or _KEEP.search(plain))


def picks(quote: str, number: int, *, position: int = 0, last: bool = False) -> bool:
    """Whether the owner's quoted pick is this choice's number, or its place in one short list."""
    said = set(_plain(quote).split())
    if number and str(number) in said:
        return True
    return bool(position) and (
        (position <= len(_ORDINALS) and bool(set(_ORDINALS[position - 1]) & said))
        or (last and "last" in said)
    )


def withdraws(text: str, *, card_just_shown: bool) -> bool:
    """Whether the whole message only withdraws the prepared card."""
    plain = _plain(text)
    return bool(_WITHDRAW.fullmatch(plain) or (card_just_shown and _WITHDRAW_NEXT.fullmatch(plain)))


__all__ = [
    "accepts",
    "agrees_to_remove",
    "holds",
    "picks",
    "sets_aside",
    "starts_another",
    "withdraws",
]
