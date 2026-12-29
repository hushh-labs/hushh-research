import unittest

from hushh_mcp.services.shopping.comparison import LISTINGS, UPC, read_listing


class ComparisonTests(unittest.TestCase):
    def setUp(self):
        self.listing = LISTINGS[0]
        self.variant = {
            "id": self.listing.variant,
            "barcode": UPC,
            "price": 12345,
            "available": True,
        }

    def quote(self, currency="USD", **changes):
        return read_listing(self.listing, {"variants": [{**self.variant, **changes}]}, currency)

    def test_same_variant_price_in_integer_minor_units(self):
        self.assertEqual(self.quote()["cents"], 12345)

    def test_conflicting_variant_prices_are_unverified_in_either_order(self):
        changed = {**self.variant, "price": 500}
        for rows in ([self.variant, changed], [changed, self.variant]):
            result = read_listing(self.listing, {"variants": rows}, "USD")
            self.assertEqual(result["status"], "unverified")
            self.assertNotIn("cents", result)

    def test_numeric_strings_zero_and_out_of_range_prices_are_unverified(self):
        for price in ("34995", 0, 100_000_001):
            with self.subTest(price=price):
                self.assertEqual(self.quote(price=price)["status"], "unverified")

    def test_sold_out_variant_keeps_the_source_but_has_no_price(self):
        result = self.quote(available=False)
        self.assertEqual(result["status"], "sold_out")
        self.assertTrue(result["url"].startswith(self.listing.page))
        self.assertNotIn("cents", result)

    def test_ineligible_rows_cannot_rank(self):
        for changes in (
            {"barcode": None},
            {"id": 7},
            {"price": True},
            {"price": -1},
            {"available": False},
            {"currency": "CAD"},
        ):
            with self.subTest(changes=changes):
                self.assertNotIn("cents", self.quote(**changes))


class IssuerCatalogTests(unittest.TestCase):
    def test_review_window_and_public_terms(self):
        from datetime import timedelta

        from hushh_mcp.services.shopping.card_offers import REVIEW_WINDOW, REVIEWED, issuer_offers

        rates = {o["id"]: o["basisPoints"] for o in issuer_offers(REVIEWED)}
        self.assertEqual(rates, {"active-cash": 200, "quicksilver": 150})
        self.assertEqual(issuer_offers(REVIEWED - timedelta(days=1)), [])
        self.assertEqual(issuer_offers(REVIEWED + REVIEW_WINDOW), [])
