"""Unit tests for the One Email Collection templates, inline CID assets, Dark Mode & hussh brand rules."""

from __future__ import annotations

import re
from email import message_from_bytes
from email.message import EmailMessage
from email.policy import default as email_default_policy

import pytest
from PIL import Image

from hushh_mcp.services.one_email_collection_templates import (
    DISCORD_URL,
    EMAIL_INLINE_ASSETS_DIR,
    HUSSH_SITE_URL,
    INSTAGRAM_URL,
    LINKEDIN_URL,
    X_URL,
    CoalescedReminderItem,
    TemplateKey,
    attach_rendered_email_bodies,
    render_coalesced_lifecycle_reminder_email,
    render_collection_email,
    render_lifecycle_reminder_email,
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

ALL_REMINDER_SUBAGENTS: tuple[str, ...] = (
    "location",
    "mail",
    "calendar",
    "finance",
    "files",
    "consent",
    "connect",
    "wallet",
    "memory",
    "career",
)


def _assert_cid_and_brand_invariants(
    *,
    subject: str,
    preheader: str,
    html_body: str,
    text_body: str,
    cta_url: str,
    inline_assets,
    origin: str,
    manage_url: str,
    unsubscribe_url: str,
    label: str,
) -> None:
    assert len(subject) >= 10
    assert len(preheader) >= 10

    # Strict brand rule: NEVER expose retired agent names ("Kai" or "Nav") anywhere
    combined = "\n".join([subject, preheader, html_body, text_body, cta_url])
    assert re.search(r"\bkai\b", combined, flags=re.IGNORECASE) is None
    assert re.search(r"\bnav\b", combined, flags=re.IGNORECASE) is None
    assert "/one/kai" not in combined

    # Strict lowercase `hussh` branding (never capital-H "Hussh" in email body/footer!)
    assert "Hussh" not in html_body, f"Capital-H 'Hussh' found in HTML for {label}"
    assert "Hussh" not in text_body, f"Capital-H 'Hussh' found in plain text for {label}"
    assert 'hu<span class="one-sig-ssh" style="color:#b8894d;">ssh</span>' in html_body
    assert "Every person owns their information." in html_body
    assert "Every person owns their information." in text_body
    assert HUSSH_SITE_URL in html_body
    assert HUSSH_SITE_URL in text_body

    # Strict real-customer email rule: zero "[TEST]" or test-body placeholders
    assert "[test]" not in combined.lower()
    assert "test email" not in combined.lower()
    assert "test body" not in combined.lower()
    assert "uat test" not in combined.lower()

    # Verified social links & zero YouTube / metrics.* links
    for social_url in (DISCORD_URL, X_URL, LINKEDIN_URL, INSTAGRAM_URL):
        assert social_url in html_body
        assert social_url in text_body
    assert "youtube.com" not in combined.lower()
    assert "youtu.be" not in combined.lower()
    assert "metrics.hussh" not in combined.lower()
    assert "#activity-emails" not in combined.lower()
    assert manage_url in html_body
    assert unsubscribe_url in html_body

    # First-class Dark Mode negotiation & Outlook dark selectors (never `light only`!)
    assert '<meta name="color-scheme" content="light dark" />' in html_body
    assert '<meta name="supported-color-schemes" content="light dark" />' in html_body
    assert "light only" not in html_body
    assert "@media (prefers-color-scheme: dark)" in html_body
    assert "[data-ogsc]" in html_body
    assert "@media only screen and (max-width: 600px)" in html_body

    # Inline MIME CID asset invariants:
    # 1. Every `<img src="...">` uses `cid:` (zero slow remote HTTPS fetches in default mode).
    # 2. Every `cid:` matches an attached `InlineEmailAsset` backed by a real PNG under
    #    `consent-protocol/hushh_mcp/data/email-assets/`.
    # 3. Every packaged PNG has alpha transparency (no baked white/pastel opaque RGB box!)
    #    and stays strictly within compact byte budgets for 0ms instant inbox rendering.
    img_srcs = re.findall(r'<img[^>]+src="([^"]+)"', html_body)
    assert len(img_srcs) >= 6
    assert all(src.startswith("cid:") for src in img_srcs), (
        f"Non-CID remote image found in {label}: {img_srcs}"
    )
    referenced_cids = {src.removeprefix("cid:") for src in img_srcs}
    declared_cids = {a.cid for a in inline_assets}
    assert referenced_cids == declared_cids, (
        f"CID mismatch in {label}: html={referenced_cids} vs assets={declared_cids}"
    )

    # Zero duplicate non-mark icons (only `one-hushh-mark@hussh.ai` may appear in header + footer)
    non_mark_srcs = [s for s in img_srcs if s != "cid:one-hushh-mark@hussh.ai"]
    assert len(non_mark_srcs) == len(set(non_mark_srcs)), (
        f"Duplicate non-mark icon found in {label}: {non_mark_srcs}"
    )

    total_inline_bytes = 0
    for asset in inline_assets:
        local_file = EMAIL_INLINE_ASSETS_DIR / asset.filename
        assert local_file.is_file(), f"Missing packaged inline asset: {local_file}"
        sz = local_file.stat().st_size
        assert 200 < sz <= 25_000, f"Inline asset {asset.filename} out of budget ({sz} bytes)"
        total_inline_bytes += sz
        with Image.open(local_file) as im:
            assert im.mode in {"RGBA", "P"} and (im.mode == "RGBA" or "transparency" in im.info), (
                f"Asset {asset.filename} must have transparency for Dark Mode (got mode={im.mode})"
            )
    assert total_inline_bytes <= 45_000, (
        f"Total inline CID payload for {label} too large: {total_inline_bytes} bytes"
    )
    assert f"{origin}/privacy" in html_body


@pytest.mark.parametrize("template_key", ALL_TEMPLATES)
@pytest.mark.parametrize(
    "origin",
    [
        "https://uat.one.hussh.ai",
        "https://one.hussh.ai",
    ],
)
def test_collection_templates_enforce_cid_dark_mode_lowercase_hussh_and_assets(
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
    _assert_cid_and_brand_invariants(
        subject=rendered.subject,
        preheader=rendered.preheader,
        html_body=rendered.html_body,
        text_body=rendered.text_body,
        cta_url=rendered.cta_url,
        inline_assets=rendered.inline_assets,
        origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
        label=template_key,
    )

    assert "one-card-outer" in rendered.html_body
    assert "one-card-inner" in rendered.html_body
    if template_key not in {"welcome_option_a", "gentle_reminder"}:
        assert "one-gutter" in rendered.html_body
    if template_key not in {"welcome_option_a", "gentle_reminder", "product_highlights"}:
        assert "one-stack-col" in rendered.html_body
        assert "one-stack-mascot" in rendered.html_body


@pytest.mark.parametrize("subagent_key", ALL_REMINDER_SUBAGENTS)
def test_lifecycle_reminder_templates_enforce_cid_dark_mode_and_hussh_footer(
    subagent_key: str,
) -> None:
    origin = "https://one.hussh.ai"
    manage_url = f"{origin}/one/profile/account#email-updates"
    unsub_url = (
        f"{origin}/email/unsubscribe/lifecycle.{'a' * 64}.1700000000000000.0.tier3.{'b' * 64}"
    )
    rendered = render_lifecycle_reminder_email(
        subagent_key=subagent_key,
        trigger_key=f"{subagent_key}.test_trigger",
        subject="Action waiting for your review.",
        preheader="Review and confirm on your terms in One.",
        headline="An update is waiting.",
        body="Open One whenever you are ready to review this item.",
        context_label="PENDING ACTION",
        context_detail="One item is waiting for your review",
        cta_label="Open One",
        cta_path="/one",
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )
    _assert_cid_and_brand_invariants(
        subject=rendered.subject,
        preheader=rendered.preheader,
        html_body=rendered.html_body,
        text_body=rendered.text_body,
        cta_url=rendered.cta_url,
        inline_assets=rendered.inline_assets,
        origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
        label=f"lifecycle:{subagent_key}",
    )


def test_coalesced_digest_and_rfc2387_multipart_related_mime_structure() -> None:
    origin = "https://one.hussh.ai"
    manage_url = f"{origin}/one/profile/account#email-updates"
    unsub_url = (
        f"{origin}/email/unsubscribe/lifecycle.{'a' * 64}.1700000000000000.0.tier3.{'b' * 64}"
    )
    rendered = render_coalesced_lifecycle_reminder_email(
        items=[
            CoalescedReminderItem(
                subagent_key="location",
                section_label="Location",
                summary="Reply to Neelesh's pending location request.",
                cta_path="/one/location?section=approvals",
            ),
            CoalescedReminderItem(
                subagent_key="consent",
                section_label="Privacy & Access",
                summary="Review Neelesh's pending private question request.",
                cta_path="/one/consent",
            ),
        ],
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )
    _assert_cid_and_brand_invariants(
        subject=rendered.subject,
        preheader=rendered.preheader,
        html_body=rendered.html_body,
        text_body=rendered.text_body,
        cta_url=rendered.cta_url,
        inline_assets=rendered.inline_assets,
        origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
        label="lifecycle:coalesced",
    )

    msg = EmailMessage()
    msg["From"] = "hussh One <one@hushh.ai>"
    msg["To"] = "member@hushh.ai"
    msg["Subject"] = rendered.subject
    attach_rendered_email_bodies(
        msg,
        text_body=rendered.text_body,
        html_body=rendered.html_body,
        inline_assets=rendered.inline_assets,
    )

    raw_bytes = msg.as_bytes()
    assert len(raw_bytes) < 60_000, f"Serialized MIME email unexpectedly heavy: {len(raw_bytes)}B"

    parsed = message_from_bytes(raw_bytes, policy=email_default_policy)
    assert parsed.get_content_type() == "multipart/alternative"
    subparts = parsed.get_payload()
    assert len(subparts) == 2
    assert subparts[0].get_content_type() == "text/plain"
    assert subparts[1].get_content_type() == "multipart/related"
    assert subparts[1].get_param("type") == "text/html"

    related_parts = subparts[1].get_payload()
    assert related_parts[0].get_content_type() == "text/html"
    image_parts = related_parts[1:]
    assert len(image_parts) == len(rendered.inline_assets)
    for img_part in image_parts:
        assert img_part.get_content_type() == "image/png"
        assert img_part.get_content_disposition() == "inline"
        cid_header = str(img_part["Content-ID"] or "")
        assert cid_header.startswith("<one-") and cid_header.endswith("@hussh.ai>")
        assert img_part["X-Attachment-Id"] == cid_header.strip("<>")


def test_outlook_dark_mode_rules_cover_every_prefers_color_scheme_dark_class() -> None:
    """Every class restyled in prefers-color-scheme: dark must have an Outlook [data-ogsc]/[data-ogsb] rule."""
    rendered = render_collection_email(
        "welcome_option_a",
        one_origin="https://one.hussh.ai",
        manage_url="https://one.hussh.ai/one/profile/account#email-updates",
        unsubscribe_url="https://one.hussh.ai/email/unsubscribe/demo",
    )
    style_match = re.search(
        r"<style\b[^>]*>(.*?)</style>",
        rendered.html_body,
        flags=re.IGNORECASE | re.DOTALL,
    )
    assert style_match is not None
    css = style_match.group(1)

    dark_block_match = re.search(
        r"@media\s*\(prefers-color-scheme:\s*dark\)\s*\{(.*?)\n\s*\}",
        css,
        flags=re.DOTALL,
    )
    assert dark_block_match is not None
    dark_css = dark_block_match.group(1)

    dark_classes = set(re.findall(r"\.(one-[a-z0-9-]+)\b", dark_css))
    assert dark_classes, "Expected .one-* dark mode selectors inside prefers-color-scheme: dark"

    outlook_classes = set(re.findall(r"\[data-ogs[bc]\]\s+\.(one-[a-z0-9-]+)\b", css))
    missing = sorted(dark_classes - outlook_classes)
    assert not missing, (
        f"Dark-mode classes missing Outlook [data-ogsc]/[data-ogsb] parity: {missing}"
    )

    # Surfaces that carry light linear-gradients must clear background-image in Outlook dark mode
    assert re.search(
        r"\[data-ogsc\]\s+\.one-welcome-hero[^{]*\{[^}]*background-image:\s*none\s*!important",
        css,
    )
    assert re.search(
        r"\[data-ogsc\]\s+\.one-sig-card[^{]*\{[^}]*background-image:\s*none\s*!important",
        css,
    )

    # WCAG AA contrast tokens: dark CTA stays #0070e2 (>= 4.7:1) and light footer tokens pass AA
    assert "#2484ff" not in css.lower()
    assert "#0070e2" in dark_css.lower()
    assert "color:#7f5a26;" in rendered.html_body
    assert "color:#5c6370;" in rendered.html_body
    assert "color:#9e7438;" not in rendered.html_body
    assert "color:#858c99;" not in rendered.html_body
