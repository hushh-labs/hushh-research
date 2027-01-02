"""Manually reviewed US issuer terms, in basis points; public discovery only."""

from datetime import date, timedelta

REVIEWED = date(2026, 12, 28)
REVIEW_WINDOW = timedelta(days=30)
CARDS = (
    (
        "active-cash",
        "Wells Fargo",
        "Active Cash",
        200,
        "https://creditcards.wellsfargo.com/active-cash-credit-card/",
    ),
    (
        "quicksilver",
        "Capital One",
        "Quicksilver Rewards",
        150,
        "https://www.capitalone.com/credit-cards/quicksilver/",
    ),
)


def issuer_offers(on: date) -> list[dict]:
    if not REVIEWED <= on < REVIEWED + REVIEW_WINDOW:
        return []
    return [
        {
            "id": key,
            "issuer": issuer,
            "name": name,
            "basisPoints": rate,
            "annualFeeCents": 0,
            "termsUrl": url,
            "reviewed": REVIEWED.isoformat(),
            "reviewUntil": (REVIEWED + REVIEW_WINDOW).isoformat(),
        }
        for key, issuer, name, rate, url in CARDS
    ]
