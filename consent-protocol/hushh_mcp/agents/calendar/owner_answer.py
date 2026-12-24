"""Whether a short reply answers the question One just asked about a Calendar guest.

Who the owner adds, leaves out or picks is read by ``participant_intake`` and quoted
from the owner. This module only reads a plain yes or no, a card being called off, and
which numbered choice a quoted pick means. Unrecognised wording is not consent: the
guest stays and One asks once more.

A yes in front of an edit answers the edit. "ok make it 6" changes the time and says nothing
about whose address to use, so ``recipient_answer`` returns only the part of a message that
is about the recipient, and everything that settles a recipient reads that part.

An address nobody has confirmed needs an explicit yes to it. A question, a no or a hesitation
anywhere in the message is not one, and neither is "send the email": that asks for the task,
not for this address.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Collection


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


# Every word an answer about a recipient can hold besides the person's own name, their mailbox
# and where it came from, which the caller adds. Closed on purpose, like the words above: one
# word outside it means that part of the message is about something else.
_USE = frozenset("use take pick choose select invite karo rakho".split())
_CHOOSE = _USE - {"invite", "karo", "rakho"}
# "Send the email" or "invite her" asks for the task. It says nothing about whose address.
_TASK = frozenset("send add book go invite karo".split())
_TASK_THING = frozenset("email emails mail address mailbox id contact".split())
_HESITATES = _phrase(
    "hm+|maybe|perhaps|possibly|unsure|hold on|hang on|let me (?:check|think|see)|idk|shayad|ruko"
)
_ASKS_FIRST = frozenset("is are was were whose which what who does did kya kaun".split())
_POINTS = frozenset(
    "one email emails mail address mailbox id contact number option choice last person both all "
    "everyone everybody dono donon sab sabhi sabko wala wali first 1st second 2nd third 3rd fourth "
    "4th fifth 5th pehla pehle dusra doosra teesra chautha paanchva पहला दूसरा तीसरा दोनों सब सभी सबको वाला".split()
)
_ANSWER = (
    _USE
    | _POINTS
    | frozenset(
        "yes y yep yeah yup ya ok okay sure confirm confirmed correct agreed approve approved go "
        "ahead do it sounds good for please haan haa hanji ji theek thik bilkul si oui हाँ हां जी ठीक "
        "a add alright am at book by cool fine from great her hers him his i in is its me mean meant "
        "my nice of oh perfect pls plz right send so thank thanks that thats the their them these "
        "this those to instead wahi with works you your hai hain ka ke ki ko se use usko vahi वही है".split()
    )
)
_PARTS = re.compile(
    r"[,;:!?।\n]+|\.(?=\s|$)|(?<!\S)(?:and|but|then|also|plus|aur|phir|और|फिर)(?!\S)",
    re.IGNORECASE,
)
# A quoted pick that also changes something is an edit, whatever else it points at.
_EDITS = _phrase(
    "make|change|move|shift|set|push|edit|rewrite|reword|rename|update|shorten|shorter|longer",
    "reschedule|remove|delete|karna|kar do|karke",
)


def _plain(text: str) -> str:
    """Casefolded words. Letters, digits, their marks and ``@`` stay; the rest separates."""
    folded = unicodedata.normalize("NFKC", text).casefold().replace("'", "").replace("’", "")
    kept = (c if c == "@" or unicodedata.category(c)[0] in "LNM" else " " for c in folded)
    return " ".join("".join(kept).split())


def asks(text: str) -> bool:
    """Whether the owner is asking something, with or without a question mark."""
    if "?" in unicodedata.normalize("NFKC", text) or "؟" in text:
        return True
    parts = [_NO.sub(" ", _plain(one)).split() for one in _PARTS.split(text)]
    return any(part and part[0] in _ASKS_FIRST for part in parts)


def _named(about: Collection[str]) -> set[str]:
    return {word for one in about for word in _plain(re.sub(r"[@._+-]", " ", one)).split()}


def accepts(text: str) -> bool:
    """An explicit yes with nothing taking it back. "ok make it 6" is a yes to the new time."""
    plain = _plain(text)
    return bool(_YES.search(plain)) and not _NO.search(plain) and not only_sets_time(text)


def recipient_answer(text: str, about: Collection[str] = ()) -> str:
    """The part of the message that answers which recipient to use, or nothing.

    ``about`` holds the names, mailboxes and sources that were offered. A message made only of
    answer words counts whole, so "ok" on its own is an answer. Beside anything else, a part
    counts only when it points at a recipient: "yes use that email and make it 6" does, while
    the "ok" of "ok, make it 6" or "ok make it shorter" does not.

    A question answers nothing. Nor does a message with a no in it, unless all of it is about
    the recipient ("no, not that one") or the no is to one of the choices ("not 2, use 1").
    """
    if "@" in text:
        return text  # The owner wrote the address out, which every caller checks for itself.
    if asks(text):
        return ""
    named = _named(about)
    spoken = re.sub(r"['’]s(?!\w)", "", text)  # "Bo's work one" is about Bo.
    parts = [part for one in _PARTS.split(spoken) if (part := _plain(one))]

    def answers(part: str) -> bool:
        return all(w.isdecimal() or w in _ANSWER or w in named for w in part.split())

    def points(part: str) -> bool:
        words = set(part.split())
        if words & _TASK:  # "send it to the work one" picks, "send the email" does not.
            words -= _TASK | _TASK_THING | named
        return bool(words & (_USE | _POINTS | named)) or any(w.isdecimal() for w in words)

    def only_the_task(part: str) -> bool:
        return bool(set(part.split()) & _TASK) and not points(part) and not _YES.search(part)

    if parts and all(answers(part) for part in parts):
        return "" if all(only_the_task(part) for part in parts) else text
    # "not 2, use 1" names a choice to refuse it. Dropping that half would change the answer.
    if any(_NO.search(p) and points(kept := _NO.sub(" ", p)) and answers(kept) for p in parts):
        return text
    if _NO.search(_plain(text)):
        return ""
    return " and ".join(part for part in parts if answers(part) and points(part))


def approves(text: str, about: Collection[str] = (), *, to_invite: bool = False) -> bool:
    """Whether the owner explicitly takes the one recipient just suggested to them.

    A yes, "use that", "1", or its own words with "one" ("the hushh one") do. ``to_invite``
    says One asked whether to invite someone, so "invite her" answers that too.
    """
    said = _plain(text)
    if asks(text) or _NO.search(said) or _HESITATES.search(said):
        return False
    if to_invite and re.match(r"(?:invite|add) (?:her|him|them)(?!\S)", said):
        return True
    plain = _plain(recipient_answer(text, about))
    words = set(plain.split())
    # An address written out is the owner's own, never a yes to the one suggested.
    if not words or "@" in plain or any(w.isdecimal() and int(w) != 1 for w in words):
        return False
    if any(set(names) & words for names in _ORDINALS[1:]):
        return False  # "The second one" is not the only one there is.
    return bool(_YES.search(plain) or "1" in words) or _singles_out(words, about)


def _singles_out(words: set[str], about: Collection[str]) -> bool:
    """Whether these words take the suggestion itself: "use that", "the hushh one"."""
    own_words = _named(about) - _POINTS - _TASK
    picks_one = words & own_words and words & {"one", "wala", "wali", "past", "old"}
    return bool(words & _CHOOSE or picks_one)


# These say whom or what the answer is for, so it stands without the question before it.
_SAYS_WHAT_FOR = _TASK_THING | frozenset(
    "her him them hers his past old invite drop leave remove skip out without hata".split()
)


def leans_on_question(text: str, about: Collection[str] = ()) -> bool:
    """Whether the answer means nothing without the question: "yes", "use that", "1".

    "Yes" after "30 minutes?" is about the length, so the caller checks what One asked.
    """
    return not set(_plain(text).split()) & (_SAYS_WHAT_FOR | _named(about))


def quotes_pick(quote: str, about: Collection[str] = ()) -> bool:
    """Whether a pick quoted from a longer message takes this recipient and changes nothing.

    The "ok" or the "1" of an edit can be quoted too, so neither is enough here.
    """
    plain = _plain(quote)
    return (
        approves(quote, about)
        and _singles_out(set(plain.split()), about)
        and not _EDITS.search(plain)
    )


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
    "approves",
    "asks",
    "declines",
    "holds",
    "leans_on_question",
    "only_sets_time",
    "picks",
    "quotes_pick",
    "recipient_answer",
    "sets_aside",
    "starts_another",
    "takes_all",
    "takes_several",
    "withdraws",
]
