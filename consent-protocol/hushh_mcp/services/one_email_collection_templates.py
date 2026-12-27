"""One Email Collection HTML & plain-text template renderer.

Implements the shared 600px responsive, dark-mode-native design system across:
- 01 / Welcome · Option A ("A warm welcome")
- 02 / Welcome · Option B ("A note from the team")
- 03 / Gentle reminder ("Whenever you’re ready")
- 04 / Feature · Mail ("Find the right words")
- 05 / Feature · Finance ("Make sense of your money")
- 06 / Product highlights ("More ways One can help")
- Specialist subagent feature guides: Location, Calendar, Memory, Wallet,
  Advisor, Privacy & Access, Career, and Documents.
- Single & coalesced lifecycle reminder emails.

Performance, dark-mode & brand invariants:
- Inline MIME CID delivery (`multipart/related`, `<img src="cid:...">`):
  every email embeds only the exact pre-optimized 2x Retina RGBA PNGs it uses
  (~19-35 KB total per email), eliminating external proxy round-trips for 0ms
  instant image paint on laptop and mobile without triggering Gmail clipping or
  paperclip attachment chips.
- Dark Mode support across clients: `<meta name="color-scheme" content="light dark">` +
  `@media (prefers-color-scheme: dark)` for clients that honor it (Apple Mail,
  iOS Mail, Hey, Thunderbird) + full 1-to-1 Outlook `[data-ogsc]`/`[data-ogsb]`
  surface and text parity + transparent RGBA artwork + dual-contrast X icon
  resilience for Gmail mobile auto-inversion.
- Strictly lowercase `hussh` brand mark (`hu` + official hussh gold `ssh`) in
  the signature footer and plain-text footer — never capital-H `Hussh`.
- Never expose retired internal agent names ("Kai" / "Nav") in any subject,
  preheader, eyebrow, heading, body, or plain-text copy.
- Never repeat a section icon inside the same email.
"""

from __future__ import annotations

import html
from dataclasses import dataclass
from email.message import EmailMessage
from functools import lru_cache
from pathlib import Path
from typing import Literal

TemplateKey = Literal[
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
]

AssetMode = Literal["cid", "https"]

DISCORD_URL = "https://discord.gg/B2aV9jazWq"
X_URL = "https://x.com/husshOne"
LINKEDIN_URL = "https://www.linkedin.com/company/hussh-si/"
INSTAGRAM_URL = "https://www.instagram.com/hussh.ai/"
HUSSH_SITE_URL = "https://hussh.si"

EMAIL_INLINE_ASSETS_DIR = Path(__file__).resolve().parents[1] / "data" / "email-assets"

_FONT_STACK = (
    "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'SF Pro Text', "
    "'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
)


@dataclass(frozen=True, slots=True)
class InlineEmailAsset:
    """Single inline MIME `multipart/related` PNG asset referenced via `cid:`."""

    cid: str
    filename: str
    content_type: str = "image/png"


@dataclass(frozen=True, slots=True)
class RenderedCollectionEmail:
    template_key: TemplateKey
    subject: str
    preheader: str
    html_body: str
    text_body: str
    cta_url: str
    inline_assets: tuple[InlineEmailAsset, ...] = ()


@dataclass(frozen=True, slots=True)
class RenderedLifecycleEmail:
    subagent_key: str
    trigger_key: str
    subject: str
    preheader: str
    html_body: str
    text_body: str
    cta_url: str
    inline_assets: tuple[InlineEmailAsset, ...] = ()


@dataclass(frozen=True, slots=True)
class CoalescedReminderItem:
    subagent_key: str
    section_label: str
    summary: str
    cta_path: str


def _cid_for_filename(filename: str) -> str:
    stem = Path(filename).stem.lower()
    return f"one-{stem}@hussh.ai"


@lru_cache(maxsize=64)
def load_inline_email_asset_bytes(filename: str) -> bytes:
    """Read and cache a packaged inline email PNG from `hushh_mcp/data/email-assets/`."""
    safe_name = Path(filename).name
    if safe_name != filename or not safe_name.endswith(".png"):
        raise ValueError(f"Unsupported inline email asset filename: {filename!r}")
    asset_path = EMAIL_INLINE_ASSETS_DIR / safe_name
    if not asset_path.is_file():
        raise FileNotFoundError(f"Packaged inline email asset missing: {asset_path}")
    return asset_path.read_bytes()


def attach_rendered_email_bodies(
    msg: EmailMessage,
    *,
    text_body: str,
    html_body: str,
    inline_assets: tuple[InlineEmailAsset, ...] = (),
) -> None:
    """Attach plain-text, HTML, and RFC 2387 inline CID PNGs to an `EmailMessage`.

    Produces `multipart/alternative` -> (`text/plain`, `multipart/related` ->
    `text/html` + inline `image/png` parts with `Content-ID`, `Content-Disposition:
    inline`, and `X-Attachment-Id`) so Gmail, Apple Mail, and Outlook paint every
    image at 0ms without showing attachment paperclips.
    """
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype="html")
    if not inline_assets:
        return

    payload = msg.get_payload()
    if not isinstance(payload, list) or not payload:
        return
    html_part = payload[-1]
    seen_cids: set[str] = set()
    for asset in inline_assets:
        if asset.cid in seen_cids:
            continue
        seen_cids.add(asset.cid)
        raw = load_inline_email_asset_bytes(asset.filename)
        maintype, subtype = asset.content_type.split("/", 1)
        html_part.add_related(
            raw,
            maintype=maintype,
            subtype=subtype,
            cid=f"<{asset.cid}>",
            filename=asset.filename,
            disposition="inline",
        )
        related_parts = html_part.get_payload()
        if isinstance(related_parts, list) and related_parts:
            related_parts[-1]["X-Attachment-Id"] = asset.cid
    if seen_cids:
        html_part.set_param("type", "text/html")


class _AssetCollector:
    """Tracks referenced images for a single email render in deterministic order."""

    def __init__(self, *, origin: str, mode: AssetMode) -> None:
        self._origin = origin.rstrip("/")
        self._mode = mode
        self._by_cid: dict[str, InlineEmailAsset] = {}

    def src(self, filename: str, *, web_subpath: str | None = None) -> str:
        if self._mode == "https":
            rel = web_subpath or (
                "hushh-mark.png" if filename == "hushh-mark.png" else f"welcome/{filename}"
            )
            return html.escape(f"{self._origin}/brand/{rel}", quote=True)
        cid = _cid_for_filename(filename)
        if cid not in self._by_cid:
            self._by_cid[cid] = InlineEmailAsset(cid=cid, filename=filename)
        return f"cid:{cid}"

    @property
    def assets(self) -> tuple[InlineEmailAsset, ...]:
        return tuple(self._by_cid.values())


@dataclass(frozen=True, slots=True)
class _SpecialistSpec:
    eyebrow: str
    eyebrow_color: str
    eyebrow_class: str
    icon_file: str
    pose_file: str
    pose_alt: str
    subject: str
    preheader: str
    headline: str
    body: str
    prompt: str
    cta_path: str
    navy_header: bool = False


_SPECIALIST_SPECS: dict[str, _SpecialistSpec] = {
    "feature_finance": _SpecialistSpec(
        eyebrow="Finance",
        eyebrow_color="#9cc3e6",
        eyebrow_class="one-eyebrow-sky",
        icon_file="icon-finance.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One reviewing your portfolio",
        subject="Your money, a little clearer.",
        preheader="Ask One to explain your portfolio in plain English.",
        headline="Make sense of<br>your money.",
        body="Ask One to explain your portfolio in plain English.",
        prompt="“Help me understand my portfolio.”",
        cta_path="/one",
        navy_header=True,
    ),
    "feature_location": _SpecialistSpec(
        eyebrow="Location",
        eyebrow_color="#1e73e8",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-location.png",
        pose_file="pose-06-open.png",
        pose_alt="One helping you share location safely",
        subject="Share where you are, on your terms.",
        preheader="Check in or share live location with people you trust.",
        headline="Share with people<br>you trust.",
        body="Send a quick check-in or share your live arrival window, and turn it off whenever you want.",
        prompt="“Share my live location for 30 minutes.”",
        cta_path="/one/location",
    ),
    "feature_calendar": _SpecialistSpec(
        eyebrow="Calendar",
        eyebrow_color="#1e73e8",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-calendar.png",
        pose_file="pose-04-typing.png",
        pose_alt="One helping you plan your week",
        subject="A calmer view of your week.",
        preheader="Ask One what is coming up or find time that works.",
        headline="Make room in<br>your week.",
        body="See what is ahead, spot conflicts early, and plan around what matters in plain English.",
        prompt="“What does my schedule look like tomorrow?”",
        cta_path="/one/calendar",
    ),
    "feature_memory": _SpecialistSpec(
        eyebrow="Memory",
        eyebrow_color="#d96b27",
        eyebrow_class="one-eyebrow-orange",
        icon_file="icon-memory.png",
        pose_file="pose-03-listening.png",
        pose_alt="One listening attentively",
        subject="Keep important details close at hand.",
        preheader="Save personal notes and preferences in your private Memory.",
        headline="Remember what<br>matters to you.",
        body="Keep everyday notes, preferences, and personal details organized privately, ready whenever you ask.",
        prompt="“Remember my frequent-flyer number and seat preference.”",
        cta_path="/one/pkm",
    ),
    "feature_wallet": _SpecialistSpec(
        eyebrow="Wallet",
        eyebrow_color="#c88214",
        eyebrow_class="one-eyebrow-amber",
        icon_file="icon-wallet.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One organizing your cards",
        subject="Your cards and passes, neatly organized.",
        preheader="Keep everyday cards ready whenever you need them.",
        headline="Keep your cards<br>in one place.",
        body="Organize your cards and passes privately so they are easy to reach whenever you need them.",
        prompt="“Show the cards saved in my wallet.”",
        cta_path="/one/wallet",
    ),
    "feature_advisor": _SpecialistSpec(
        eyebrow="Advisor",
        eyebrow_color="#7c4dff",
        eyebrow_class="one-eyebrow-purple",
        icon_file="icon-connect.png",
        pose_file="pose-01-wave.png",
        pose_alt="One connecting you with trusted advisors",
        subject="Connect with people and advisors you trust.",
        preheader="Find verified advisors and manage every connection on your terms.",
        headline="Guidance from<br>people you trust.",
        body="Connect with verified advisors and trusted people while keeping every shared detail under your control.",
        prompt="“Show verified advisors I can connect with.”",
        cta_path="/one/connect",
    ),
    "feature_consent": _SpecialistSpec(
        eyebrow="Privacy & Access",
        eyebrow_color="#3f51b5",
        eyebrow_class="one-eyebrow-indigo",
        icon_file="icon-consent.png",
        pose_file="pose-02-sincere.png",
        pose_alt="One keeping your permissions clear",
        subject="Every permission, clear at a glance.",
        preheader="Review who can see what and adjust access anytime.",
        headline="Your privacy,<br>always in view.",
        body="Review active approvals in plain English and pause or revoke access in a single tap.",
        prompt="“Show which permissions are active right now.”",
        cta_path="/one/consent",
    ),
    "feature_career": _SpecialistSpec(
        eyebrow="Career",
        eyebrow_color="#334155",
        eyebrow_class="one-eyebrow-slate",
        icon_file="icon-career.png",
        pose_file="pose-04-typing.png",
        pose_alt="One helping with your career notes",
        subject="Clearer next steps for your work.",
        preheader="Organize experience, goals, and preparation in one place.",
        headline="Shape your next<br>career move.",
        body="Summarize your experience, prepare for conversations, and keep your career notes clear.",
        prompt="“Help me tighten my role summary in plain English.”",
        cta_path="/one/career",
    ),
    "feature_files": _SpecialistSpec(
        eyebrow="Documents",
        eyebrow_color="#2563eb",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-files.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One reviewing your documents",
        subject="Find what matters in your documents.",
        preheader="Ask One to summarize a file or pull out key details.",
        headline="Clear answers<br>from your files.",
        body="Open a document and ask One to explain the important dates and details in plain English.",
        prompt="“Summarize the key points in this document.”",
        cta_path="/one/files",
    ),
}


def _wordmark_left_html(
    origin: str,
    collector: _AssetCollector,
    *,
    on_dark_surface: bool = False,
) -> str:
    text_color = "#ffffff" if on_dark_surface else "#14171f"
    ink_class = "" if on_dark_surface else ' class="one-ink"'
    mark_src = collector.src("hushh-mark.png", web_subpath="hushh-mark.png")
    home_url = html.escape(f"{origin}/one", quote=True)
    return (
        f'<a href="{home_url}" style="text-decoration:none;display:inline-block;">'
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
        "<tr>"
        '<td valign="middle" style="padding-right:10px;">'
        f'<img src="{mark_src}" width="32" height="32" alt="One" '
        'style="display:block;width:32px;height:32px;border:0;border-radius:16px;" />'
        "</td>"
        f'<td valign="middle"{ink_class} style="font-family:{_FONT_STACK};font-size:30px;'
        f'line-height:32px;font-weight:700;letter-spacing:-0.03em;color:{text_color};">'
        "One"
        "</td>"
        "</tr>"
        "</table>"
        "</a>"
    )


def _eyebrow_badge_html(
    *,
    icon_src: str,
    label: str,
    color: str,
    eyebrow_class: str,
    dark_surface: bool = False,
) -> str:
    esc_label = html.escape(label)
    if dark_surface:
        icon_cell = (
            '<td valign="middle" style="padding-right:8px;">'
            '<table role="presentation" cellpadding="0" cellspacing="0" border="0" '
            'style="background-color:#ffffff;border-radius:6px;">'
            '<tr><td style="padding:3px;">'
            f'<img src="{icon_src}" width="14" height="14" alt="{esc_label}" '
            'style="display:block;width:14px;height:14px;border:0;" />'
            "</td></tr></table>"
            "</td>"
        )
    else:
        icon_cell = (
            '<td valign="middle" style="padding-right:7px;">'
            f'<img src="{icon_src}" width="16" height="16" alt="{esc_label}" '
            'style="display:block;width:16px;height:16px;border:0;" />'
            "</td>"
        )
    return (
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
        "<tr>"
        f"{icon_cell}"
        f'<td valign="middle" class="{eyebrow_class}" style="font-family:{_FONT_STACK};font-size:13px;'
        f'line-height:18px;font-weight:600;letter-spacing:-0.01em;color:{color};">'
        f"{esc_label}"
        "</td>"
        "</tr>"
        "</table>"
    )


def _pill_cta_html(
    href: str,
    *,
    align: Literal["left", "center"] = "left",
    label: str = "Open One",
) -> str:
    esc_href = html.escape(href, quote=True)
    esc_label = html.escape(label)
    td_align = "center" if align == "center" else "left"
    margin_css = "0 auto" if align == "center" else "0"
    return (
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
        f'<tr><td align="{td_align}">'
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:{margin_css};">'
        "<tr>"
        '<td align="center" bgcolor="#0070e2" class="one-cta-td" '
        'style="background-color:#0070e2;background-image:linear-gradient(#0070e2,#0070e2);border-radius:999px;">'
        f'<a href="{esc_href}" class="one-cta-a" style="display:inline-block;padding:13px 28px;'
        f"font-family:{_FONT_STACK};font-size:15px;line-height:20px;font-weight:600;"
        'color:#ffffff;text-decoration:none;border-radius:999px;white-space:nowrap;">'
        f'{esc_label}&nbsp;&nbsp;<span style="font-weight:400;">&rarr;</span>'
        "</a>"
        "</td>"
        "</tr>"
        "</table>"
        "</td></tr></table>"
    )


def _footer_html(
    *,
    origin: str,
    collector: _AssetCollector,
    manage_url: str,
    unsubscribe_url: str,
    align: Literal["left", "center"] = "left",
) -> str:
    esc_discord = html.escape(DISCORD_URL, quote=True)
    esc_x = html.escape(X_URL, quote=True)
    esc_linkedin = html.escape(LINKEDIN_URL, quote=True)
    esc_instagram = html.escape(INSTAGRAM_URL, quote=True)
    esc_site = html.escape(HUSSH_SITE_URL, quote=True)
    esc_privacy = html.escape(f"{origin}/privacy", quote=True)
    esc_manage = html.escape(manage_url, quote=True)
    esc_unsub = html.escape(unsubscribe_url, quote=True)

    mark_src = collector.src("hushh-mark.png", web_subpath="hushh-mark.png")
    icon_discord = collector.src("icon-discord.png")
    icon_x_slate = collector.src("icon-x-slate.png", web_subpath="welcome/icon-x.png")
    icon_x_light = collector.src("icon-x-light.png", web_subpath="welcome/icon-x.png")
    icon_li = collector.src("icon-linkedin.png")
    icon_ig = collector.src("icon-instagram.png")

    td_align = "center" if align == "center" else "left"
    legal_align = "center" if align == "center" else "left"

    return f"""
          <tr>
            <td class="one-card-outer" style="padding:0 16px 16px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-sig-card" style="background-color:#f8f7f3;background-image:linear-gradient(135deg,#faf9f6 0%,#f4f2ec 100%);border:1px solid #e7e0d2;border-radius:14px;overflow:hidden;">
                <tr>
                  <td align="left" class="one-card-inner one-sig-band" style="padding:18px 22px 14px 22px;border-bottom:1px solid #e8e3d9;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td width="54" valign="middle" style="padding-right:14px;">
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:44px;height:44px;border-radius:22px;background-color:#ffffff;border:1.5px solid #c9a46c;">
                            <tr>
                              <td align="center" valign="middle" style="padding:4px;">
                                <img src="{mark_src}" width="32" height="32" alt="hussh" style="display:block;width:32px;height:32px;border:0;border-radius:16px;" />
                              </td>
                            </tr>
                          </table>
                        </td>
                        <td valign="middle" align="left">
                          <div class="one-sig-hu" style="font-family:{_FONT_STACK};font-size:19px;line-height:22px;font-weight:700;letter-spacing:-0.03em;color:#14171f;">
                            hu<span class="one-sig-ssh" style="color:#b8894d;">ssh</span><span class="one-sig-one" style="font-weight:500;font-size:13px;color:#5c6370;letter-spacing:0.01em;">&nbsp;&middot;&nbsp;one</span>
                          </div>
                          <div class="one-sig-labs" style="font-family:{_FONT_STACK};font-size:9.5px;line-height:14px;font-weight:600;letter-spacing:0.14em;text-transform:uppercase;color:#7f5a26;margin-top:2px;">
                            super intelligence labs
                          </div>
                          <div class="one-sig-rule" style="width:110px;height:1px;background-color:#e0d5c0;margin:6px 0 5px 0;font-size:0;line-height:0;">&nbsp;</div>
                          <div class="one-sig-tag" style="font-family:{_FONT_STACK};font-size:11.5px;line-height:16px;color:#5c6370;">
                            <a href="{esc_site}" class="one-sig-domain" style="color:#1f2937;font-weight:600;text-decoration:none;">hussh.si</a>
                            &nbsp;<span class="one-muted" style="color:#9ca3af;">&middot;</span>&nbsp;
                            <span style="font-style:italic;">Every person owns their information.</span>
                          </div>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td align="{td_align}" class="one-card-inner" style="padding:12px 22px 15px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-sig-actions-col">
                          <a href="{esc_discord}" class="one-sig-pill" style="display:inline-block;text-decoration:none;background-color:#ffffff;border:1px solid #e2e4ea;border-radius:999px;padding:6px 12px;">
                            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                              <tr>
                                <td valign="middle" style="padding-right:6px;">
                                  <img src="{icon_discord}" width="15" height="15" alt="Discord" style="display:block;width:15px;height:15px;border:0;" />
                                </td>
                                <td valign="middle" class="one-sig-pill-text" style="font-family:{_FONT_STACK};font-size:12px;line-height:15px;font-weight:600;color:#14171f;white-space:nowrap;">
                                  Join Discord&nbsp;<span class="one-muted" style="font-weight:400;color:#6b7280;">&rarr;</span>
                                </td>
                              </tr>
                            </table>
                          </a>
                        </td>
                        <td valign="middle" align="right" class="one-sig-socials-col">
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-left:auto;">
                            <tr>
                              <td style="padding-left:6px;">
                                <a href="{esc_x}" class="one-sig-pill" style="display:inline-block;width:28px;height:28px;border-radius:8px;background-color:#ffffff;border:1px solid #e2e4ea;text-align:center;line-height:28px;text-decoration:none;">
                                  <img src="{icon_x_slate}" width="13" height="13" alt="X" class="one-x-light-mode" style="display:inline-block;width:13px;height:13px;border:0;vertical-align:middle;" /><!--[if !mso]><!--><img src="{icon_x_light}" width="13" height="13" alt="X" class="one-x-dark-mode" style="display:none;max-height:0;overflow:hidden;width:13px;height:13px;border:0;vertical-align:middle;" /><!--<![endif]-->
                                </a>
                              </td>
                              <td style="padding-left:6px;">
                                <a href="{esc_linkedin}" class="one-sig-pill" style="display:inline-block;width:28px;height:28px;border-radius:8px;background-color:#ffffff;border:1px solid #e2e4ea;text-align:center;line-height:28px;text-decoration:none;">
                                  <img src="{icon_li}" width="14" height="14" alt="LinkedIn" style="display:inline-block;width:14px;height:14px;border:0;vertical-align:middle;" />
                                </a>
                              </td>
                              <td style="padding-left:6px;">
                                <a href="{esc_instagram}" class="one-sig-pill" style="display:inline-block;width:28px;height:28px;border-radius:8px;background-color:#ffffff;border:1px solid #e2e4ea;text-align:center;line-height:28px;text-decoration:none;">
                                  <img src="{icon_ig}" width="14" height="14" alt="Instagram" style="display:inline-block;width:14px;height:14px;border:0;vertical-align:middle;" />
                                </a>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                    <div class="one-sig-legal" style="font-family:{_FONT_STACK};font-size:11.5px;line-height:17px;color:#5c6370;margin-top:11px;text-align:{legal_align};">
                      <a href="{esc_privacy}" class="one-sig-link" style="color:#374151;text-decoration:underline;">Privacy</a>
                      &nbsp;&middot;&nbsp;
                      <a href="{esc_manage}" class="one-sig-link" style="color:#374151;text-decoration:underline;">Manage emails</a>
                      &nbsp;&middot;&nbsp;
                      <a href="{esc_unsub}" class="one-sig-link" style="color:#374151;text-decoration:underline;">Unsubscribe</a>
                      <span class="one-muted" style="color:#5c6370;">&nbsp;&nbsp;&bull;&nbsp;&nbsp;Sent because you opted in to One updates.</span>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>"""


def _shell_html(*, title: str, preheader: str, inner_rows_html: str) -> str:
    esc_title = html.escape(title)
    esc_preheader = html.escape(preheader)
    return f"""<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>{esc_title}</title>
  <style type="text/css">
    :root {{ color-scheme: light dark; supported-color-schemes: light dark; }}
    *, *::before, *::after {{ box-sizing: border-box; }}
    body, table, td, p, a {{ -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }}
    table, td {{ mso-table-lspace: 0pt; mso-table-rspace: 0pt; }}
    img {{ -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }}
    @media (prefers-color-scheme: dark) {{
      body, .one-bg {{ background-color: #090b10 !important; color: #f4f6fb !important; }}
      .one-shell {{ background-color: #141720 !important; border-color: #262c3a !important; }}
      .one-card {{ background-color: #1c212d !important; border-color: #2d3548 !important; }}
      .one-welcome-hero {{ background-color: #121d33 !important; background-image: linear-gradient(180deg,#121d33 0%,#172238 100%) !important; border-color: #243554 !important; }}
      .one-mail-prompt {{ background-color: #1e293b !important; color: #f4f6fb !important; }}
      .one-mail-draft {{ background-color: #171d29 !important; border-color: #2d3548 !important; }}
      .one-ink {{ color: #f4f6fb !important; }}
      .one-body {{ color: #b4bfd4 !important; }}
      .one-muted {{ color: #8c97ae !important; }}
      .one-divider {{ border-color: #262c3a !important; }}
      .one-cta-td {{ background-color: #0070e2 !important; background-image: linear-gradient(#0070e2,#0070e2) !important; }}
      .one-cta-a {{ color: #ffffff !important; }}
      .one-eyebrow-blue {{ color: #60a5fa !important; }}
      .one-eyebrow-sky {{ color: #9cc3e6 !important; }}
      .one-eyebrow-indigo {{ color: #93a4ff !important; }}
      .one-eyebrow-purple {{ color: #b794f4 !important; }}
      .one-eyebrow-teal {{ color: #2dd4bf !important; }}
      .one-eyebrow-rose {{ color: #fb7185 !important; }}
      .one-eyebrow-amber {{ color: #fbbf24 !important; }}
      .one-eyebrow-orange {{ color: #fb923c !important; }}
      .one-eyebrow-slate {{ color: #cbd5e1 !important; }}
      .one-sig-card {{ background-color: #0e1015 !important; background-image: linear-gradient(135deg,#0c0e13 0%,#151822 100%) !important; border-color: #2d261b !important; }}
      .one-sig-band {{ border-bottom-color: #222633 !important; }}
      .one-sig-hu {{ color: #ffffff !important; }}
      .one-sig-ssh {{ color: #d4a96a !important; }}
      .one-sig-one {{ color: #8e96a8 !important; }}
      .one-sig-labs {{ color: #c9a46c !important; }}
      .one-sig-rule {{ background-color: #3a3123 !important; }}
      .one-sig-domain {{ color: #e2e8f0 !important; }}
      .one-sig-tag {{ color: #a8a29e !important; }}
      .one-sig-pill {{ background-color: #1a1e29 !important; border-color: #2b3242 !important; }}
      .one-sig-pill-text {{ color: #f1f5f9 !important; }}
      .one-sig-legal {{ color: #8e96a8 !important; }}
      .one-sig-link {{ color: #cbd5e1 !important; }}
      .one-x-light-mode {{ display: none !important; max-height: 0 !important; overflow: hidden !important; }}
      .one-x-dark-mode {{ display: inline-block !important; max-height: none !important; overflow: visible !important; }}
    }}
    [data-ogsc] .one-bg, [data-ogsb] .one-bg {{ background-color: #090b10 !important; color: #f4f6fb !important; }}
    [data-ogsc] .one-shell, [data-ogsb] .one-shell {{ background-color: #141720 !important; border-color: #262c3a !important; }}
    [data-ogsc] .one-card, [data-ogsb] .one-card {{ background-color: #1c212d !important; border-color: #2d3548 !important; }}
    [data-ogsc] .one-welcome-hero, [data-ogsb] .one-welcome-hero {{ background-color: #121d33 !important; background-image: none !important; border-color: #243554 !important; }}
    [data-ogsc] .one-mail-prompt, [data-ogsb] .one-mail-prompt {{ background-color: #1e293b !important; color: #f4f6fb !important; }}
    [data-ogsc] .one-mail-draft, [data-ogsb] .one-mail-draft {{ background-color: #171d29 !important; border-color: #2d3548 !important; }}
    [data-ogsc] .one-ink {{ color: #f4f6fb !important; }}
    [data-ogsc] .one-body {{ color: #b4bfd4 !important; }}
    [data-ogsc] .one-muted {{ color: #8c97ae !important; }}
    [data-ogsc] .one-divider, [data-ogsb] .one-divider {{ border-color: #262c3a !important; }}
    [data-ogsc] .one-cta-td, [data-ogsb] .one-cta-td {{ background-color: #0070e2 !important; background-image: linear-gradient(#0070e2,#0070e2) !important; }}
    [data-ogsc] .one-cta-a {{ color: #ffffff !important; }}
    [data-ogsc] .one-eyebrow-blue {{ color: #60a5fa !important; }}
    [data-ogsc] .one-eyebrow-sky {{ color: #9cc3e6 !important; }}
    [data-ogsc] .one-eyebrow-indigo {{ color: #93a4ff !important; }}
    [data-ogsc] .one-eyebrow-purple {{ color: #b794f4 !important; }}
    [data-ogsc] .one-eyebrow-teal {{ color: #2dd4bf !important; }}
    [data-ogsc] .one-eyebrow-rose {{ color: #fb7185 !important; }}
    [data-ogsc] .one-eyebrow-amber {{ color: #fbbf24 !important; }}
    [data-ogsc] .one-eyebrow-orange {{ color: #fb923c !important; }}
    [data-ogsc] .one-eyebrow-slate {{ color: #cbd5e1 !important; }}
    [data-ogsc] .one-sig-card, [data-ogsb] .one-sig-card {{ background-color: #0e1015 !important; background-image: none !important; border-color: #2d261b !important; }}
    [data-ogsc] .one-sig-band, [data-ogsb] .one-sig-band {{ border-bottom-color: #222633 !important; }}
    [data-ogsc] .one-sig-hu {{ color: #ffffff !important; }}
    [data-ogsc] .one-sig-ssh {{ color: #d4a96a !important; }}
    [data-ogsc] .one-sig-one {{ color: #8e96a8 !important; }}
    [data-ogsc] .one-sig-labs {{ color: #c9a46c !important; }}
    [data-ogsc] .one-sig-rule, [data-ogsb] .one-sig-rule {{ background-color: #3a3123 !important; }}
    [data-ogsc] .one-sig-domain {{ color: #e2e8f0 !important; }}
    [data-ogsc] .one-sig-tag {{ color: #a8a29e !important; }}
    [data-ogsc] .one-sig-pill, [data-ogsb] .one-sig-pill {{ background-color: #1a1e29 !important; border-color: #2b3242 !important; }}
    [data-ogsc] .one-sig-pill-text {{ color: #f1f5f9 !important; }}
    [data-ogsc] .one-sig-legal {{ color: #8e96a8 !important; }}
    [data-ogsc] .one-sig-link {{ color: #cbd5e1 !important; }}
    [data-ogsc] .one-x-light-mode {{ display: none !important; max-height: 0 !important; overflow: hidden !important; }}
    [data-ogsc] .one-x-dark-mode {{ display: inline-block !important; max-height: none !important; overflow: visible !important; }}
    @media only screen and (max-width: 600px) {{
      .one-outer-pad {{ padding: 0 !important; }}
      .one-shell {{ width: 100% !important; max-width: 100% !important; border-radius: 0 !important; border-left: none !important; border-right: none !important; }}
      .one-gutter {{ padding-left: 24px !important; padding-right: 24px !important; }}
      .one-card-outer {{ padding-left: 12px !important; padding-right: 12px !important; }}
      .one-card-inner {{ padding-left: 16px !important; padding-right: 16px !important; }}
      .one-prompt-inner {{ padding: 16px 18px !important; }}
      .one-headline {{ font-size: 26px !important; line-height: 32px !important; }}
      .one-welcome-wordmark {{ font-size: 48px !important; line-height: 52px !important; }}
      .one-stack-col {{ display: block !important; width: auto !important; max-width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; text-align: left !important; }}
      .one-stack-mascot {{ display: block !important; width: auto !important; max-width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; padding-top: 16px !important; text-align: left !important; }}
      .one-stack-mascot-img {{ margin-left: 0 !important; margin-right: auto !important; }}
      .one-sig-actions-col {{ display: block !important; width: 100% !important; text-align: left !important; padding-bottom: 10px !important; }}
      .one-sig-socials-col {{ display: block !important; width: 100% !important; text-align: left !important; }}
      .one-sig-socials-col table {{ margin-left: 0 !important; }}
      .one-sig-socials-col td {{ padding-left: 0 !important; padding-right: 6px !important; }}
    }}
  </style>
</head>
<body class="one-bg" style="margin:0;padding:0;background-color:#f2f4f8;color:#14171f;font-family:{_FONT_STACK};-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    {esc_preheader}&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-bg" style="background-color:#f2f4f8;">
    <tr>
      <td align="center" class="one-outer-pad" style="padding:28px 12px;">
        <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-shell" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e5e8f0;border-radius:16px;overflow:hidden;">
{inner_rows_html}
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>"""


def _plain_footer(*, origin: str, manage_url: str, unsubscribe_url: str) -> str:
    return (
        "hussh · one · super intelligence labs\n"
        f"{HUSSH_SITE_URL} · Every person owns their information.\n\n"
        f"Join Discord: {DISCORD_URL}\n"
        f"X: {X_URL} | LinkedIn: {LINKEDIN_URL} | Instagram: {INSTAGRAM_URL}\n\n"
        f"Privacy: {origin}/privacy\n"
        f"Manage emails: {manage_url}\n"
        f"Unsubscribe: {unsubscribe_url}\n\n"
        "Sent because you opted in to One updates.\n"
        "hussh\n"
    )


def render_collection_email(
    template_key: TemplateKey,
    *,
    one_origin: str,
    manage_url: str,
    unsubscribe_url: str,
    asset_mode: AssetMode = "cid",
) -> RenderedCollectionEmail:
    """Render HTML, plain-text, and inline CID asset list for any One Collection template."""
    origin = one_origin.rstrip("/")
    collector = _AssetCollector(origin=origin, mode=asset_mode)

    if template_key == "welcome_option_a":
        subject = "Welcome to One. We're glad you're here."
        preheader = "A little help for everyday life."
        cta_url = f"{origin}/one"
        mark_src = collector.src("hushh-mark.png", web_subpath="hushh-mark.png")
        orbit_src = collector.src("pose-01-orbit-welcome.png")
        footer_center = _footer_html(
            origin=origin,
            collector=collector,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
            align="center",
        )
        rows = f"""
          <tr>
            <td class="one-card-outer" style="padding:16px 16px 12px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-welcome-hero" style="background-color:#eef5ff;background-image:linear-gradient(180deg,#eef5ff 0%,#f7faff 100%);border:1px solid #dbeafe;border-radius:14px;">
                <tr>
                  <td align="center" class="one-card-inner" style="padding:34px 24px 10px 24px;">
                    <img src="{mark_src}" width="36" height="36" alt="One" style="display:block;width:36px;height:36px;border:0;border-radius:18px;margin:0 auto;" />
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-muted" style="padding:0 24px 2px 24px;font-family:{_FONT_STACK};font-size:14px;line-height:20px;color:#6b7280;">
                    Welcome to
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-welcome-wordmark one-ink" style="padding:0 24px 16px 24px;font-family:{_FONT_STACK};font-size:56px;line-height:60px;font-weight:700;letter-spacing:-0.04em;color:#14171f;">
                    One
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-ink" style="padding:0 24px 14px 24px;font-family:{_FONT_STACK};font-size:26px;line-height:32px;font-weight:700;letter-spacing:-0.02em;color:#14171f;">
                    A little help for<br />everyday life.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:4px 20px 18px 20px;">
                    <img src="{orbit_src}" width="300" alt="One waving hello" style="display:block;width:300px;max-width:100%;height:auto;border:0;margin:0 auto;" />
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-ink" style="padding:0 24px 6px 24px;font-family:{_FONT_STACK};font-size:16px;line-height:24px;font-weight:600;color:#14171f;">
                    Your private Agent, here for you.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-body" style="padding:0 24px 24px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#475061;">
                    One helps with your mail, money, and more.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 34px 24px;">
                    {_pill_cta_html(cta_url, align="center")}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="one-card-outer" style="padding:0 16px 12px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:12px;">
                <tr>
                  <td align="center" class="one-card-inner one-ink" style="padding:20px 24px 4px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:700;color:#14171f;">
                    Start with a question.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-body" style="padding:0 24px 20px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#475061;">
                    &ldquo;Help me reply to an email.&rdquo;
                  </td>
                </tr>
              </table>
            </td>
          </tr>
{footer_center}"""
        text = (
            "Welcome to One\n"
            "A little help for everyday life.\n\n"
            "Your private Agent, here for you.\n"
            "One helps with your mail, money, and more.\n\n"
            f"Open One -> {cta_url}\n\n"
            "Start with a question:\n"
            "“Help me reply to an email.”\n\n"
            + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
        )
        return RenderedCollectionEmail(
            template_key=template_key,
            subject=subject,
            preheader=preheader,
            html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
            text_body=text,
            cta_url=cta_url,
            inline_assets=collector.assets,
        )

    if template_key == "welcome_option_b":
        subject = "Good to have you here."
        preheader = "Meet One, your private Agent for everyday life."
        cta_url = f"{origin}/one"
        wordmark = _wordmark_left_html(origin, collector)
        pose_src = collector.src("pose-02-sincere.png")
        footer_left = _footer_html(
            origin=origin,
            collector=collector,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
            align="left",
        )
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 24px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              Good to have you here.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-ink" style="padding:0 40px 10px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#14171f;">
              Meet One, your private Agent for everyday life.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 24px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#475061;">
              Ask for help with an email or a money question.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left")}
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 28px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-divider" style="border-top:1px solid #eaedf3;">
                <tr>
                  <td style="padding-top:22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col one-body" style="font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#475061;padding-right:16px;">
                          Happy to have you with us,<br />
                          <strong class="one-ink" style="color:#14171f;font-weight:700;">The One team</strong>
                        </td>
                        <td valign="middle" align="right" width="96" class="one-stack-col one-stack-mascot">
                          <img src="{pose_src}" width="84" alt="One greeting you warmly" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
{footer_left}"""
        text = (
            "One\n\n"
            "Good to have you here.\n\n"
            "Meet One, your private Agent for everyday life.\n"
            "Ask for help with an email or a money question.\n\n"
            f"Open One -> {cta_url}\n\n"
            "Happy to have you with us,\n"
            "The One team\n\n"
            + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
        )
        return RenderedCollectionEmail(
            template_key=template_key,
            subject=subject,
            preheader=preheader,
            html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
            text_body=text,
            cta_url=cta_url,
            inline_assets=collector.assets,
        )

    if template_key == "gentle_reminder":
        subject = "A little help, whenever you need it."
        preheader = "Start with one thing you'd like a hand with."
        cta_url = f"{origin}/one"
        mark_src = collector.src("hushh-mark.png", web_subpath="hushh-mark.png")
        pose_src = collector.src("pose-03-listening.png")
        footer_center = _footer_html(
            origin=origin,
            collector=collector,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
            align="center",
        )
        rows = f"""
          <tr>
            <td align="center" class="one-gutter" style="padding:36px 40px 20px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                <tr>
                  <td valign="middle" style="padding-right:10px;">
                    <img src="{mark_src}" width="32" height="32" alt="One" style="display:block;width:32px;height:32px;border:0;border-radius:16px;" />
                  </td>
                  <td valign="middle" class="one-ink" style="font-family:{_FONT_STACK};font-size:30px;line-height:32px;font-weight:700;letter-spacing:-0.03em;color:#14171f;">
                    One
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter" style="padding:0 40px 18px 40px;">
              <img src="{pose_src}" width="94" alt="One listening attentively" style="display:block;width:94px;height:auto;border:0;margin:0 auto;" />
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter one-headline one-ink" style="padding:0 40px 12px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              Whenever you&rsquo;re ready.
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter" style="padding:0 40px 24px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="width:100%;max-width:380px;margin:0 auto;">
                <tr>
                  <td align="center" class="one-body" style="font-family:{_FONT_STACK};font-size:16px;line-height:24px;color:#475061;">
                    One can help you draft a reply when you need&nbsp;the&nbsp;words.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="center")}
            </td>
          </tr>
          <tr>
            <td class="one-card-outer" style="padding:0 16px 12px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:12px;">
                <tr>
                  <td align="center" class="one-card-inner one-muted" style="padding:18px 24px 4px 24px;font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7280;">
                    Try asking
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-ink" style="padding:0 24px 18px 24px;font-family:{_FONT_STACK};font-size:16px;line-height:23px;font-weight:600;color:#14171f;">
                    &ldquo;Help me reply to this email.&rdquo;
                  </td>
                </tr>
              </table>
            </td>
          </tr>
{footer_center}"""
        text = (
            "One\n\n"
            "Whenever you're ready.\n"
            "One can help you draft a reply when you need the words.\n\n"
            f"Open One -> {cta_url}\n\n"
            "Try asking:\n"
            '"Help me reply to this email."\n\n'
            + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
        )
        return RenderedCollectionEmail(
            template_key=template_key,
            subject=subject,
            preheader=preheader,
            html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
            text_body=text,
            cta_url=cta_url,
            inline_assets=collector.assets,
        )

    if template_key == "feature_mail":
        subject = "A little help with your next reply."
        preheader = "Tell One what to say. Get a draft to review."
        cta_url = f"{origin}/one/email"
        wordmark = _wordmark_left_html(origin, collector)
        icon_mail = collector.src("icon-mail.png")
        pose_src = collector.src("pose-04-typing.png")
        footer_left = _footer_html(
            origin=origin,
            collector=collector,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
            align="left",
        )
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {_eyebrow_badge_html(icon_src=icon_mail, label="Mail", color="#c83b5e", eyebrow_class="one-eyebrow-rose")}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              Find the right words.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#475061;">
              Tell One what you want to say, and get a draft to&nbsp;review.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div class="one-muted" style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7280;margin-bottom:8px;">
                            For example
                          </div>
                          <div class="one-mail-prompt" style="background-color:#eef5ff;border-radius:10px;padding:10px 14px;font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:500;color:#14171f;margin-bottom:10px;">
                            &ldquo;Ask for more time.&rdquo;
                          </div>
                          <div class="one-mail-draft" style="background-color:#ffffff;border:1px solid #e6ebf2;border-radius:10px;padding:12px 14px;">
                            <div class="one-muted" style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#6b7280;margin-bottom:4px;">
                              One&rsquo;s draft
                            </div>
                            <div class="one-ink" style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#14171f;">
                              Could I send this tomorrow? Thanks for your patience.
                            </div>
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_src}" width="84" alt="One typing a reply" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left")}
            </td>
          </tr>
{footer_left}"""
        text = (
            "One - Mail\n\n"
            "Find the right words.\n"
            "Tell One what you want to say, and get a draft to review.\n\n"
            "For example:\n"
            '"Ask for more time."\n\n'
            "One's draft:\n"
            "Could I send this tomorrow? Thanks for your patience.\n\n"
            f"Open One -> {cta_url}\n\n"
            + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
        )
        return RenderedCollectionEmail(
            template_key=template_key,
            subject=subject,
            preheader=preheader,
            html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
            text_body=text,
            cta_url=cta_url,
            inline_assets=collector.assets,
        )

    if template_key == "product_highlights":
        subject = "A few things to try with One."
        preheader = "Mail, money, and more. Start with what matters to you."
        cta_url = f"{origin}/one"
        wordmark = _wordmark_left_html(origin, collector)
        orbit_src = collector.src("pose-06-orbit-highlights.png")
        footer_left = _footer_html(
            origin=origin,
            collector=collector,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
            align="left",
        )
        loc_url = html.escape(f"{origin}/one/location", quote=True)
        mail_url = html.escape(f"{origin}/one/email", quote=True)
        fin_url = html.escape(f"{origin}/one", quote=True)
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 10px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              More ways One can help.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 20px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:24px;color:#475061;">
              Start with what matters to you.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 22px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:14px;">
                <tr>
                  <td align="center" style="padding:18px 16px;">
                    <img src="{orbit_src}" width="280" alt="More ways One can help" style="display:block;width:280px;max-width:100%;height:auto;border:0;margin:0 auto;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 24px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" class="one-divider" style="padding:12px 0;border-bottom:1px solid #eaedf3;">
                    <a href="{loc_url}" style="text-decoration:none;display:block;">
                      <div class="one-ink" style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#14171f;margin-bottom:3px;">Location&nbsp;<span class="one-muted" style="font-weight:400;color:#6b7280;">&rarr;</span></div>
                      <div class="one-body" style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#475061;">Share where you are with people you trust.</div>
                    </a>
                  </td>
                </tr>
                <tr>
                  <td align="left" class="one-divider" style="padding:12px 0;border-bottom:1px solid #eaedf3;">
                    <a href="{mail_url}" style="text-decoration:none;display:block;">
                      <div class="one-ink" style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#14171f;margin-bottom:3px;">Mail&nbsp;<span class="one-muted" style="font-weight:400;color:#6b7280;">&rarr;</span></div>
                      <div class="one-body" style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#475061;">Find the words for your next reply.</div>
                    </a>
                  </td>
                </tr>
                <tr>
                  <td align="left" style="padding:12px 0;">
                    <a href="{fin_url}" style="text-decoration:none;display:block;">
                      <div class="one-ink" style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#14171f;margin-bottom:3px;">Finance&nbsp;<span class="one-muted" style="font-weight:400;color:#6b7280;">&rarr;</span></div>
                      <div class="one-body" style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#475061;">Understand your money in plain English.</div>
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left")}
            </td>
          </tr>
{footer_left}"""
        text = (
            "One\n\n"
            "More ways One can help.\n"
            "Start with what matters to you.\n\n"
            f"- Location - Share where you are with people you trust: {origin}/one/location\n"
            f"- Mail - Find the words for your next reply: {origin}/one/email\n"
            f"- Finance - Understand your money in plain English: {origin}/one\n\n"
            f"Open One -> {cta_url}\n\n"
            + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
        )
        return RenderedCollectionEmail(
            template_key=template_key,
            subject=subject,
            preheader=preheader,
            html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
            text_body=text,
            cta_url=cta_url,
            inline_assets=collector.assets,
        )

    spec = _SPECIALIST_SPECS.get(template_key)
    if spec is None:
        raise ValueError(f"Unsupported One Email Collection template: {template_key}")

    cta_url = f"{origin}{spec.cta_path}"
    wordmark = _wordmark_left_html(origin, collector, on_dark_surface=spec.navy_header)
    icon_src = collector.src(spec.icon_file)
    pose_src = collector.src(spec.pose_file)
    footer_left = _footer_html(
        origin=origin,
        collector=collector,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
        align="left",
    )
    esc_body = html.escape(spec.body)
    esc_prompt = html.escape(spec.prompt)
    esc_pose_alt = html.escape(spec.pose_alt, quote=True)
    headline_plain = spec.headline.replace("<br>", " ").replace("<br />", " ")

    eyebrow_badge = _eyebrow_badge_html(
        icon_src=icon_src,
        label=spec.eyebrow,
        color=spec.eyebrow_color,
        eyebrow_class=spec.eyebrow_class,
        dark_surface=spec.navy_header,
    )

    if spec.navy_header:
        header_rows = f"""
          <tr>
            <td class="one-card-outer" style="padding:16px 16px 24px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0f2a42;background-image:linear-gradient(135deg,#0f2744 0%,#16365e 100%);border-radius:14px;">
                <tr>
                  <td align="left" class="one-card-inner" style="padding:28px 24px 18px 24px;">
                    {wordmark}
                  </td>
                </tr>
                <tr>
                  <td align="left" class="one-card-inner" style="padding:0 24px 10px 24px;">
                    {eyebrow_badge}
                  </td>
                </tr>
                <tr>
                  <td align="left" class="one-card-inner one-headline" style="padding:0 24px 30px 24px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#ffffff;">
                    {spec.headline}
                  </td>
                </tr>
              </table>
            </td>
          </tr>"""
    else:
        header_rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {eyebrow_badge}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              {spec.headline}
            </td>
          </tr>"""

    rows = f"""{header_rows}
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#475061;">
              {esc_body}
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div class="one-muted" style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7280;margin-bottom:6px;">
                            Try asking
                          </div>
                          <div class="one-ink" style="font-family:{_FONT_STACK};font-size:17px;line-height:24px;font-weight:600;color:#14171f;">
                            {esc_prompt}
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_src}" width="84" alt="{esc_pose_alt}" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left")}
            </td>
          </tr>
{footer_left}"""

    text = (
        f"One · {spec.eyebrow}\n\n"
        f"{headline_plain}\n"
        f"{spec.body}\n\n"
        "Try asking:\n"
        f"{spec.prompt}\n\n"
        f"Open One -> {cta_url}\n\n"
        + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
    )
    return RenderedCollectionEmail(
        template_key=template_key,
        subject=spec.subject,
        preheader=spec.preheader,
        html_body=_shell_html(title=spec.subject, preheader=spec.preheader, inner_rows_html=rows),
        text_body=text,
        cta_url=cta_url,
        inline_assets=collector.assets,
    )


@dataclass(frozen=True, slots=True)
class _ReminderVisualSpec:
    eyebrow: str
    eyebrow_color: str
    eyebrow_class: str
    icon_file: str
    pose_file: str
    pose_alt: str


_REMINDER_VISUAL_SPECS: dict[str, _ReminderVisualSpec] = {
    "location": _ReminderVisualSpec(
        eyebrow="Location",
        eyebrow_color="#1e73e8",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-location.png",
        pose_file="pose-06-open.png",
        pose_alt="One helping you manage your Location update",
    ),
    "mail": _ReminderVisualSpec(
        eyebrow="Mail",
        eyebrow_color="#c83b5e",
        eyebrow_class="one-eyebrow-rose",
        icon_file="icon-mail.png",
        pose_file="pose-04-typing.png",
        pose_alt="One keeping your draft ready",
    ),
    "calendar": _ReminderVisualSpec(
        eyebrow="Calendar",
        eyebrow_color="#1e73e8",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-calendar.png",
        pose_file="pose-04-typing.png",
        pose_alt="One helping you keep your week organized",
    ),
    "finance": _ReminderVisualSpec(
        eyebrow="Finance",
        eyebrow_color="#0f766e",
        eyebrow_class="one-eyebrow-teal",
        icon_file="icon-finance.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One holding your Finance review ready",
    ),
    "files": _ReminderVisualSpec(
        eyebrow="Documents",
        eyebrow_color="#2563eb",
        eyebrow_class="one-eyebrow-blue",
        icon_file="icon-files.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One holding your document review ready",
    ),
    "consent": _ReminderVisualSpec(
        eyebrow="Privacy & Access",
        eyebrow_color="#3f51b5",
        eyebrow_class="one-eyebrow-indigo",
        icon_file="icon-consent.png",
        pose_file="pose-02-sincere.png",
        pose_alt="One keeping your access decisions clear",
    ),
    "connect": _ReminderVisualSpec(
        eyebrow="Advisor",
        eyebrow_color="#7c4dff",
        eyebrow_class="one-eyebrow-purple",
        icon_file="icon-connect.png",
        pose_file="pose-01-wave.png",
        pose_alt="One helping with your trusted connections",
    ),
    "wallet": _ReminderVisualSpec(
        eyebrow="Wallet",
        eyebrow_color="#c88214",
        eyebrow_class="one-eyebrow-amber",
        icon_file="icon-wallet.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One keeping your Wallet cards ready",
    ),
    "memory": _ReminderVisualSpec(
        eyebrow="Memory",
        eyebrow_color="#d96b27",
        eyebrow_class="one-eyebrow-orange",
        icon_file="icon-memory.png",
        pose_file="pose-03-listening.png",
        pose_alt="One holding your private Memory notes ready",
    ),
    "career": _ReminderVisualSpec(
        eyebrow="Career",
        eyebrow_color="#334155",
        eyebrow_class="one-eyebrow-slate",
        icon_file="icon-career.png",
        pose_file="pose-04-typing.png",
        pose_alt="One keeping your Career draft ready",
    ),
}


def render_lifecycle_reminder_email(
    *,
    subagent_key: str,
    trigger_key: str,
    subject: str,
    preheader: str,
    headline: str,
    body: str,
    context_label: str,
    context_detail: str,
    cta_label: str,
    cta_path: str,
    one_origin: str,
    manage_url: str,
    unsubscribe_url: str,
    asset_mode: AssetMode = "cid",
) -> RenderedLifecycleEmail:
    """Render a single zero-repetition, dark-mode-ready reminder email with inline CID assets."""
    visual = _REMINDER_VISUAL_SPECS.get(subagent_key)
    if visual is None:
        raise ValueError(f"Unsupported reminder subagent: {subagent_key!r}")

    origin = one_origin.rstrip("/")
    clean_path = cta_path if cta_path.startswith("/") else f"/{cta_path}"
    cta_url = f"{origin}{clean_path}"
    collector = _AssetCollector(origin=origin, mode=asset_mode)
    wordmark = _wordmark_left_html(origin, collector)
    icon_src = collector.src(visual.icon_file)
    pose_src = collector.src(visual.pose_file)
    eyebrow_badge = _eyebrow_badge_html(
        icon_src=icon_src,
        label=visual.eyebrow,
        color=visual.eyebrow_color,
        eyebrow_class=visual.eyebrow_class,
    )
    footer_left = _footer_html(
        origin=origin,
        collector=collector,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
        align="left",
    )

    esc_headline = html.escape(headline)
    esc_body = html.escape(body)
    esc_ctx_label = html.escape(context_label)
    esc_ctx_detail = html.escape(context_detail)
    esc_pose_alt = html.escape(visual.pose_alt, quote=True)

    rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {eyebrow_badge}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              {esc_headline}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#475061;">
              {esc_body}
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div class="one-muted" style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7280;margin-bottom:6px;">
                            {esc_ctx_label}
                          </div>
                          <div class="one-ink" style="font-family:{_FONT_STACK};font-size:17px;line-height:24px;font-weight:600;color:#14171f;">
                            {esc_ctx_detail}
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_src}" width="84" alt="{esc_pose_alt}" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left", label=cta_label)}
            </td>
          </tr>
{footer_left}"""

    text = (
        f"One · {visual.eyebrow}\n\n"
        f"{headline}\n"
        f"{body}\n\n"
        f"{context_label}:\n"
        f"{context_detail}\n\n"
        f"{cta_label} -> {cta_url}\n\n"
        + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
    )
    return RenderedLifecycleEmail(
        subagent_key=subagent_key,
        trigger_key=trigger_key,
        subject=subject,
        preheader=preheader,
        html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
        text_body=text,
        cta_url=cta_url,
        inline_assets=collector.assets,
    )


def render_coalesced_lifecycle_reminder_email(
    *,
    items: list[CoalescedReminderItem],
    one_origin: str,
    manage_url: str,
    unsubscribe_url: str,
    asset_mode: AssetMode = "cid",
) -> RenderedLifecycleEmail:
    """Collapse 2+ due non-urgent items into one calm, dark-mode-ready summary email."""
    if not items:
        raise ValueError("Coalesced reminder email requires at least one item")

    origin = one_origin.rstrip("/")
    count = len(items)
    subject = f"{count} things waiting where you left off in One."
    preheader = "Pick up right where you paused whenever you're ready."
    cta_url = f"{origin}/one"
    collector = _AssetCollector(origin=origin, mode=asset_mode)
    wordmark = _wordmark_left_html(origin, collector)
    pose_src = collector.src("pose-03-listening.png")
    footer_left = _footer_html(
        origin=origin,
        collector=collector,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
        align="left",
    )

    row_blocks: list[str] = []
    plain_lines: list[str] = []
    for idx, item in enumerate(items):
        clean_path = item.cta_path if item.cta_path.startswith("/") else f"/{item.cta_path}"
        item_url = f"{origin}{clean_path}"
        esc_url = html.escape(item_url, quote=True)
        esc_label = html.escape(item.section_label)
        esc_summary = html.escape(item.summary)
        divider_cls = ' class="one-divider"' if idx < count - 1 else ""
        border_css = "border-bottom:1px solid #eaedf3;" if idx < count - 1 else ""
        row_blocks.append(
            f"""
                <tr>
                  <td align="left"{divider_cls} style="padding:14px 0;{border_css}">
                    <a href="{esc_url}" style="text-decoration:none;display:block;">
                      <div class="one-ink" style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:700;color:#14171f;margin-bottom:3px;">
                        {esc_label}&nbsp;<span class="one-muted" style="font-weight:400;color:#6b7280;">&rarr;</span>
                      </div>
                      <div class="one-body" style="font-family:{_FONT_STACK};font-size:14px;line-height:21px;color:#475061;">
                        {esc_summary}
                      </div>
                    </a>
                  </td>
                </tr>"""
        )
        plain_lines.append(f"- {item.section_label}: {item.summary} ({item_url})")

    rows_html = "".join(row_blocks)
    rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {wordmark}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">
              Pick up where you left off.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 22px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="middle" align="left" class="one-stack-col one-body" style="font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#475061;padding-right:16px;">
                    You have {count} items paused in One. Jump back into any of them with a single tap.
                  </td>
                  <td valign="middle" align="right" width="90" class="one-stack-col one-stack-mascot">
                    <img src="{pose_src}" width="80" alt="One waiting to help" class="one-stack-mascot-img" style="display:block;width:80px;max-width:80px;height:auto;border:0;margin-left:auto;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-card" style="background-color:#f8fafc;border:1px solid #e4e8f0;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:8px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
{rows_html}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 28px 40px;">
              {_pill_cta_html(cta_url, align="left", label="Open One")}
            </td>
          </tr>
{footer_left}"""

    text = (
        "One\n\n"
        "Pick up where you left off.\n"
        f"You have {count} items paused in One:\n\n"
        + "\n".join(plain_lines)
        + f"\n\nOpen One -> {cta_url}\n\n"
        + _plain_footer(origin=origin, manage_url=manage_url, unsubscribe_url=unsubscribe_url)
    )
    return RenderedLifecycleEmail(
        subagent_key="digest",
        trigger_key="lifecycle.coalesced_digest",
        subject=subject,
        preheader=preheader,
        html_body=_shell_html(title=subject, preheader=preheader, inner_rows_html=rows),
        text_body=text,
        cta_url=cta_url,
        inline_assets=collector.assets,
    )
