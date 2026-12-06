"""Unit tests for the One Email Collection (3 December 2026) templates and brand rules."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from hushh_mcp.services.one_email_collection_templates import (
    DISCORD_URL,
    INSTAGRAM_URL,
    LINKEDIN_URL,
    X_URL,
    TemplateKey,
    render_collection_email,
)

ALL_TEMPLATES: tuple[TemplateKey, ...] = (
    "welcome_option_a",
    "welcome_option_b",
    "gentle_reminder",
    "feature_mail",
    "feature_finance",
    "feature_location",
    "feature_calendar",
    "feature_memory",
    "feature_wallet",
    "feature_advisor",
    "feature_consent",
    "feature_career",
    "feature_files",
    "product_highlights",
)

WELCOME_ASSET_DIR = (
    Path(__file__).resolve().parents[3] / "hushh-webapp" / "public" / "brand" / "welcome"
)
BRAND_DIR = Path(__file__).resolve().parents[3] / "hushh-webapp" / "public" / "brand"


@pytest.mark.parametrize("template_key", ALL_TEMPLATES)
@pytest.mark.parametrize(
    "origin",
    [
        "https://uat.one.hussh.ai",
        "https://one.hussh.ai",
    ],
)
def test_collection_templates_enforce_pdf_copy_zero_kai_nav_zero_test_markers_and_assets(
    template_key: TemplateKey,
    origin: str,
) -> None:
    manage_url = f"{origin}/one/profile/account#email-updates"
    unsub_url = f"{origin}/email/unsubscribe/welcome.{'a' * 64}.1700000000.{'b' * 64}"
    rendered = render_collection_email(
        template_key,
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )

    assert rendered.template_key == template_key
    assert len(rendered.subject) >= 10
    assert len(rendered.preheader) >= 10

    # Strict brand rule: NEVER expose retired agent names ("Kai" or "Nav") anywhere
    # in subject, preheader, HTML body, plain-text body, or CTA URL!
    combined = "\n".join(
        [
            rendered.subject,
            rendered.preheader,
            rendered.html_body,
            rendered.text_body,
            rendered.cta_url,
        ]
    )
    assert re.search(r"\bkai\b", combined, flags=re.IGNORECASE) is None
    assert re.search(r"\bnav\b", combined, flags=re.IGNORECASE) is None
    assert "/one/kai" not in combined

    # Strict real-customer email rule: zero "[TEST]", "test email", "test body", or "UAT receipt" prose
    assert "[test]" not in combined.lower()
    assert "test email" not in combined.lower()
    assert "test body" not in combined.lower()
    assert "uat test" not in combined.lower()

    # Verified social links & zero YouTube / metrics.* / api.* links
    for social_url in (DISCORD_URL, X_URL, LINKEDIN_URL, INSTAGRAM_URL):
        assert social_url in rendered.html_body
        assert social_url in rendered.text_body
    assert "youtube.com" not in combined.lower()
    assert "youtu.be" not in combined.lower()
    assert "metrics.hussh" not in combined.lower()
    assert "#activity-emails" not in combined.lower()
    assert manage_url in rendered.html_body
    assert unsub_url in rendered.html_body

    # Verify every `<img src="...">` points to an actual PNG committed in `hushh-webapp/public/brand/`
    # AND appears at most once per email (zero duplicate section icons or repeated badges).
    img_urls = re.findall(r'<img[^>]+src="([^"]+)"', rendered.html_body)
    assert len(img_urls) >= 5
    assert len(img_urls) == len(set(img_urls)), (
        f"Duplicate image/icon found in {template_key}: {img_urls}"
    )
    for img_url in img_urls:
        assert img_url.startswith(f"{origin}/brand/")
        rel = img_url.removeprefix(f"{origin}/brand/")
        local_file = BRAND_DIR / rel
        assert local_file.is_file(), f"Missing committed brand asset: {local_file}"
        assert local_file.stat().st_size > 200

    # Verify responsive shell & alignment consistency across all 14 templates:
    # - Centered templates keep a centered footer; editorial/specialist templates align
    #   their footer flush-left on the exact same 40px desktop / 24px mobile spine.
    assert "@media only screen and (max-width: 600px)" in rendered.html_body
    assert "one-card-outer" in rendered.html_body
    assert "one-card-inner" in rendered.html_body
    if template_key in {"welcome_option_a", "gentle_reminder"}:
        assert (
            'align="center" class="one-card-inner" style="padding:22px 24px 12px 24px;"'
            in rendered.html_body
        )
    else:
        assert (
            'align="left" class="one-card-inner" style="padding:22px 24px 12px 24px;"'
            in rendered.html_body
        )
        assert "one-gutter" in rendered.html_body
    if template_key not in {"welcome_option_a", "gentle_reminder", "product_highlights"}:
        assert "one-stack-col" in rendered.html_body
        assert "one-stack-mascot" in rendered.html_body
