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
_ALL = _phrase("both|all|everyone|everybody|dono|donon|sab|sabhi|sabko|दोनों|सब|सभी|सबको")
# Numbers read out together, such as "1 and 2" or "1, 2", but not the "1" and "2" of "1, at 2 pm".
_NUMBER_RUN = re.compile(r"(?<!\S)\d+(?: (?:(?:and|aur|plus) )?\d+)+(?!\S)")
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

# Every word a pure change of time can hold. It is a closed list on purpose: one word outside
# it, such as a name, a yes, a no or "everyone", means the message says something more.
_CLOCK = re.compile(r"\d{1,4}(?:am|pm|h|hr|hrs|m|min|mins|st|nd|rd|th)?")
_WHEN = frozenset(
    "today tomorrow tmrw tmr tmw tonight noon midnight morning afternoon evening earlier later "
    "monday tuesday wednesday thursday friday saturday sunday aaj kal parso subah shaam baje "
    "आज कल परसों बजे".split()
)
_ABOUT_TIME = _WHEN | frozenset(
    "a an am and at by change for from half hour hours hr hrs instead it its just lets make "
    "meeting min mins minute minutes move of ok okay on only please pls pm push reschedule set "
    "shift start starting the then time timing till to until actually karo kar do ko pe par "
    "करो कर दो को पर".split()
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


def declines(text: str) -> bool:
    """A plain no, with nobody asked for in the same breath."""
    plain = _plain(text)
    return bool(_NO.search(plain)) and not _KEEP.search(plain)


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


def takes_all(text: str) -> bool:
    """Whether the owner asks for every choice, with nothing taking it back."""
    plain = _plain(text)
    return bool(_ALL.search(plain)) and not _NO.search(plain)


def takes_several(text: str, numbers: set[int]) -> bool:
    """Whether the owner asks for these numbers together, not for one of them."""
    plain = _plain(text)
    runs = [{int(n) for n in re.findall(r"\d+", run)} for run in _NUMBER_RUN.findall(plain)]
    return takes_all(text) or (not _NO.search(plain) and any(numbers <= run for run in runs))


def only_sets_time(text: str) -> bool:
    """Whether every word is about when, so the message says nothing about who comes."""
    words = _plain(text).split()
    clocks = {word for word in words if _CLOCK.fullmatch(word)}
    says_when = bool(clocks or _WHEN & set(words))
    return says_when and all(word in clocks or word in _ABOUT_TIME for word in words)


def withdraws(text: str, *, card_just_shown: bool) -> bool:
    """Whether the whole message only withdraws the prepared card."""
    plain = _plain(text)
    return bool(_WITHDRAW.fullmatch(plain) or (card_just_shown and _WITHDRAW_NEXT.fullmatch(plain)))


__all__ = [
    "accepts",
    "agrees_to_remove",
    "declines",
    "holds",
    "only_sets_time",
    "picks",
    "sets_aside",
    "starts_another",
    "takes_all",
    "takes_several",
    "withdraws",
]
