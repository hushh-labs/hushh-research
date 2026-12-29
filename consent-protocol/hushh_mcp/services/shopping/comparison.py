"""Public catalog mapping for new US retail variants. Match both variant and UPC."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Listing:
    retailer: str
    host: str
    handle: str
    variant: int

    @property
    def page(self) -> str:
        return f"https://{self.host}/products/{self.handle}"


UPC = "615104340459"
MODEL = "Sennheiser HD 600"
LISTINGS = (
    Listing("Apos Audio", "apos.audio", "sennheiser-hd-600", 47349984035052),
    Listing("Headphones.com", "headphones.com", "sennheiser-hd-600-headphones", 42516272087111),
    Listing("Bloom Audio", "bloomaudio.com", "sennheiser-hd600", 42067643203659),
)


def read_listing(listing: Listing, product: dict, currency: str) -> dict:
    """Price is merchandise only. No inference about tax, freight or card eligibility."""
    base = {"retailer": listing.retailer, "url": f"{listing.page}?variant={listing.variant}"}
    variants = product.get("variants")
    if currency != "USD" or not isinstance(variants, list):
        return {**base, "status": "unverified"}
    # A storefront variant ID identifies one item. Ambiguous rows cannot be quoted.
    matches = [
        row for row in variants if isinstance(row, dict) and row.get("id") == listing.variant
    ]
    if len(matches) != 1 or matches[0].get("barcode") != UPC:
        return {**base, "status": "unverified"}
    row = matches[0]
    if row.get("available") is False:
        return {**base, "status": "sold_out"}
    price = row.get("price")
    if row.get("available") is True and type(price) is int and 0 < price <= 100_000_000:
        return {**base, "status": "available", "cents": price}
    return {**base, "status": "unverified"}
