"""What kind of shop a receipt is from, by name and plain words. The owner's own choice wins later."""

from __future__ import annotations

import re

# First match wins, so the narrow kinds come before the wide ones.
_KINDS: tuple[tuple[str, str, str], ...] = (
    (
        "Food",
        "food",
        r"coffee|caf[eé]|crumb|bakery|pizza|restaurant|burger|sushi|taco\w*|grill|kitchen"
        r"|deli|diner|bistro|grocer\w*|supermarket|doordash|grubhub|uber ?eats|instacart"
        r"|swiggy|zomato|blinkit|deliveroo|starbucks|dunkin\w*|mcdonald\w*|chipotle"
        r"|whole foods|trader joe\w*|kroger|safeway|wegmans",
    ),
    (
        "Bills & Utilities",
        "bills",
        r"electric\w*|energy|power|water|internet|broadband|wireless|mobile|verizon|at&t"
        r"|t-mobile|comcast|xfinity|spectrum|jio|airtel|insurance|geico|rent",
    ),
    (
        "Transport",
        "transport",
        r"uber|lyft|ola|taxi|cab|rides?|metro|transit|parking|toll|e-?z ?pass|fuel"
        r"|gas station|shell|chevron|exxon",
    ),
    (
        "Travel",
        "travel",
        r"airlines?|airways|air|inn|flights?|hotels?|airbnb|vrbo|booking\.com|expedia"
        r"|marriott|hilton|hyatt|amtrak|rail\w*|delta|jetblue|indigo|makemytrip|hostel",
    ),
    (
        "Entertainment",
        "entertainment",
        r"netflix|spotify|hulu|disney\w*|hbo|max|youtube|twitch|steam|playstation|xbox"
        r"|nintendo|cinema\w*|movies?|theat(?:er|re)|tickets?|ticketmaster|stream\w*"
        r"|concert\w*|weekly|magazine|times|journal",
    ),
    (
        "Health",
        "health",
        r"pharmacy|cvs|walgreens|gym\w*|fitness|yoga|dental|dentist|doctor|clinic|medical"
        r"|health\w*|peloton",
    ),
    (
        "Software",
        "software",
        r"github|google (?:one|cloud|workspace)|icloud|apple\.com/bill|microsoft|adobe"
        r"|dropbox|notion|figma|openai|anthropic|claude|cursor|vercel|aws|cloud\w*|hosting"
        r"|domains?|software|saas|zoom|slack",
    ),
    (
        "Education",
        "education",
        r"course\w*|udemy|coursera|tuition|university|college|school",
    ),
    (
        "Donations",
        "donations",
        r"donation\w*|charity|foundation|gofundme",
    ),
    (
        "Home",
        "home",
        r"home|hearth|furniture|ikea|wayfair|lowe'?s|hardware|plumb\w*|garden|mattress"
        r"|cleaning",
    ),
    (
        "Shopping",
        "shopping",
        r"amazon|walmart|target|costco|ebay|etsy|best buy|flipkart|myntra|shop\w*|store"
        r"|books?|outdoors|clothing|shoes|nike|adidas|zara|h&m|sephora",
    ),
)
_WORDS = tuple(
    (label, icon, re.compile(rf"(?<!\w)(?:{words})(?!\w)", re.I)) for label, icon, words in _KINDS
)


def shop_kind(merchant: str | None, *, order: bool = False) -> tuple[str, str]:
    """The category and icon for a shop's name. A shop nobody knows that sent an order is Shopping."""
    for label, icon, words in _WORDS:
        if merchant and words.search(merchant):
            return label, icon
    return ("Shopping", "shopping") if order else ("Uncategorized", "general")


__all__ = ["shop_kind"]
