"""Whether the owner's own words settle a question about a Calendar guest.

One interprets the request. Leaving a guest out, setting a meeting aside or
using an unproven address also needs the owner's explicit words, because a
second tool call is One's action and never the owner's answer. Unrecognised
wording is not consent: the guest stays and One asks once more.
"""

from __future__ import annotations

import re
import unicodedata

from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name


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
_REMOVE = _phrase(
    "remove|removing|drop|skip|exclude|without|uninvite|omit|except|minus",
    "leave (?:.{0,60} )?out|take (?:.{0,60} )?(?:off|out)|no need (?:for|of|to invite)",
    "(?:dont|do not|not) (?:invite|inviting|include|including|add|adding)",
    "(?:isnt|is not|not|cant|cannot|can not|wont|will not) (?:be )?"
    "(?:coming|joining|attending|make it|come|join|attend|needed|invited)",
    r"hata\S*|nikal\S*|bina|हटा\S*|निकाल\S*|बिना",
)
_KEPT_IN = _phrase(
    r"(?:dont|do not|never|not|mat|मत) (?:\S+ ){0,2}?"
    r"(?:remove|drop|skip|exclude|omit|uninvite|leave|take|hata\S*|nikal\S*|हटा\S*|निकाल\S*)",
    r"(?:hata\S*|nikal\S*|हटा\S*|निकाल\S*) (?:mat|मत)",
)
_SEPARATE = _phrase("separate|another|new|different|second|alag|अलग")
_ORDINALS = (
    ("first", "1st", "pehla", "pehle", "पहला"),
    ("second", "2nd", "dusra", "doosra", "दूसरा"),
    ("third", "3rd", "teesra", "तीसरा"),
    ("fourth", "4th", "chautha"),
    ("fifth", "5th", "paanchva"),
)
_TIME = re.compile(
    r"\b(?:at|by|till|until|from|around|after|before|to|for|-)\s*\d{1,2}(?:[:.]\d{2})?\b"
    r"|\b\d{1,2}[:.]\d{2}\b"
    r"|\b\d{1,2}\s*(?:am|pm|a\.m|p\.m|o['’]?clock|baje|बजे|h|hrs?|hours?|min\w*|days?|weeks?)\b"
)
_CLAUSE = re.compile(r"[.,;!?\n।]|\bbut\b|(?=\bkeep\b)", re.IGNORECASE)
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


def _hits(name: str, words: set[str]) -> set[str]:
    return {word for word in normalize_spoken_name(name).split() if len(word) >= 2} & words


def removes(text: str, name: str, others: list[str], *, just_asked: bool = False) -> bool:
    """Whether the owner says to leave this one person out.

    ``just_asked`` is true only for the reply right after One asked about this
    person, when "yes" or "leave them out" can mean them without the name.
    """
    names = [name, *others]
    people = {word for one in names for word in normalize_spoken_name(one).split()}
    named_here = bool(_hits(name, set(normalize_spoken_name(text).split())))
    leaving = False
    for clause in _CLAUSE.split(text):
        plain, words = _plain(clause), set(normalize_spoken_name(clause).split())
        if not words:
            continue
        if words <= people | {"and", "also", "aur"}:
            pass  # "drop Bo, Dev and Cy": the names after the comma are still being dropped.
        else:
            leaving = bool(
                _REMOVE.search(plain) and not _KEPT_IN.search(plain) and "keep" not in plain.split()
            )
        if not leaving:
            continue
        mine = _hits(name, words)
        rivals = [_hits(other, words) for other in others]
        # A word two guests share does not say which one of them.
        if mine and not any(mine <= rival for rival in rivals):
            return True
        if just_asked and not named_here and not any(rivals):
            return True
    plain = _plain(text)
    return just_asked and accepts(text) and not _KEEP.search(plain) and "@" not in plain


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


def picks(text: str, number: int, *, position: int = 0, last: bool = False) -> bool:
    """Whether the owner answers with this choice's number, or its place in one short list.

    A number that belongs to a time ("2 PM", "at 2", "2:30") is never a choice.
    """
    said = _TIME.sub(" ", unicodedata.normalize("NFKC", text).casefold())
    plain = _plain(said).split()
    if number and str(number) in plain:
        return True
    return bool(position) and (
        (position <= len(_ORDINALS) and bool(set(_ORDINALS[position - 1]) & set(plain)))
        or (last and "last" in plain)
    )


def withdraws(text: str, *, card_just_shown: bool) -> bool:
    """Whether the whole message only withdraws the prepared card."""
    plain = _plain(text)
    return bool(_WITHDRAW.fullmatch(plain) or (card_just_shown and _WITHDRAW_NEXT.fullmatch(plain)))


__all__ = ["accepts", "holds", "picks", "removes", "sets_aside", "starts_another", "withdraws"]
