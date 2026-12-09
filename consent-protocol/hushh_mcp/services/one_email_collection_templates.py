"""One Email Collection (3 December 2026) HTML & plain-text template renderer.

Implements the shared 600px responsive design system across:
- 01 / Welcome · Option A ("A warm welcome")
- 02 / Welcome · Option B ("A note from the team")
- 03 / Gentle reminder ("Whenever you’re ready")
- 04 / Feature · Mail ("Find the right words")
- 05 / Feature · Finance ("Make sense of your money")
- 06 / Product highlights ("More ways One can help")
- Specialist subagent feature guides: Location, Calendar, Memory, Wallet,
  Advisor, Privacy & Access, Career, and Documents.

Design & brand invariants:
- Never expose retired internal agent names ("Kai" / "Nav") in any subject,
  preheader, eyebrow, heading, body, or plain-text copy — use only human
  product names ("Finance", "Advisor", "One", etc.).
- Never repeat a section icon inside the same email: each section icon appears
  at most once in the eyebrow badge, never duplicated inside prompt cards.
- Every template adheres to one consistent vertical alignment spine from top
  to bottom (left-aligned 40px desktop / 24px mobile spine for editorial and
  specialist emails; centered spine for Welcome Option A & Gentle Reminder)
  and stacks cleanly on narrow mobile screens without horizontal overflow.
"""

from __future__ import annotations

import html
from dataclasses import dataclass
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

DISCORD_URL = "https://discord.gg/B2aV9jazWq"
X_URL = "https://x.com/husshOne"
LINKEDIN_URL = "https://www.linkedin.com/company/hussh-si/"
INSTAGRAM_URL = "https://www.instagram.com/hussh.ai/"

_FONT_STACK = (
    "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'SF Pro Text', "
    "'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
)


@dataclass(frozen=True, slots=True)
class RenderedCollectionEmail:
    template_key: TemplateKey
    subject: str
    preheader: str
    html_body: str
    text_body: str
    cta_url: str


@dataclass(frozen=True, slots=True)
class _SpecialistSpec:
    eyebrow: str
    eyebrow_color: str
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


def _wordmark_left_html(origin: str, *, dark: bool = False) -> str:
    text_color = "#ffffff" if dark else "#1d1d1f"
    mark_url = html.escape(f"{origin}/brand/hushh-mark.png", quote=True)
    home_url = html.escape(f"{origin}/one", quote=True)
    return (
        f'<a href="{home_url}" style="text-decoration:none;display:inline-block;">'
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
        "<tr>"
        '<td valign="middle" style="padding-right:10px;">'
        f'<img src="{mark_url}" width="32" height="32" alt="One" '
        'style="display:block;width:32px;height:32px;border:0;border-radius:16px;" />'
        "</td>"
        f'<td valign="middle" style="font-family:{_FONT_STACK};font-size:30px;'
        f'line-height:32px;font-weight:700;letter-spacing:-0.03em;color:{text_color};">'
        "One"
        "</td>"
        "</tr>"
        "</table>"
        "</a>"
    )


def _eyebrow_badge_html(
    *,
    icon_url: str,
    label: str,
    color: str,
    dark_surface: bool = False,
) -> str:
    esc_label = html.escape(label)
    if dark_surface:
        icon_cell = (
            '<td valign="middle" style="padding-right:8px;">'
            '<table role="presentation" cellpadding="0" cellspacing="0" border="0" '
            'style="background-color:#ffffff;border-radius:6px;">'
            '<tr><td style="padding:3px;">'
            f'<img src="{icon_url}" width="14" height="14" alt="{esc_label}" '
            'style="display:block;width:14px;height:14px;border:0;" />'
            "</td></tr></table>"
            "</td>"
        )
    else:
        icon_cell = (
            '<td valign="middle" style="padding-right:7px;">'
            f'<img src="{icon_url}" width="16" height="16" alt="{esc_label}" '
            'style="display:block;width:16px;height:16px;border:0;" />'
            "</td>"
        )
    return (
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
        "<tr>"
        f"{icon_cell}"
        f'<td valign="middle" style="font-family:{_FONT_STACK};font-size:13px;'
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
        '<td align="center" bgcolor="#0070e2" style="background-color:#0070e2;border-radius:999px;">'
        f'<a href="{esc_href}" style="display:inline-block;padding:13px 28px;'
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
    manage_url: str,
    unsubscribe_url: str,
    align: Literal["left", "center"] = "left",
) -> str:
    esc_discord = html.escape(DISCORD_URL, quote=True)
    esc_x = html.escape(X_URL, quote=True)
    esc_linkedin = html.escape(LINKEDIN_URL, quote=True)
    esc_instagram = html.escape(INSTAGRAM_URL, quote=True)
    esc_privacy = html.escape(f"{origin}/privacy", quote=True)
    esc_manage = html.escape(manage_url, quote=True)
    esc_unsub = html.escape(unsubscribe_url, quote=True)

    icon_discord = html.escape(f"{origin}/brand/welcome/icon-discord.png", quote=True)
    icon_x = html.escape(f"{origin}/brand/welcome/icon-x.png", quote=True)
    icon_li = html.escape(f"{origin}/brand/welcome/icon-linkedin.png", quote=True)
    icon_ig = html.escape(f"{origin}/brand/welcome/icon-instagram.png", quote=True)

    td_align = "center" if align == "center" else "left"
    table_align = ' align="center"' if align == "center" else ""
    social_first_pad = "0 11px" if align == "center" else "0 18px 0 0"
    social_mid_pad = "0 11px" if align == "center" else "0 18px 0 0"
    social_last_pad = "0 11px" if align == "center" else "0"

    return f"""
          <tr>
            <td class="one-card-outer" style="padding:0 16px 16px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f5f5f7;border-radius:12px;">
                <tr>
                  <td align="{td_align}" class="one-card-inner" style="padding:22px 24px 12px 24px;">
                    <a href="{esc_discord}" style="text-decoration:none;display:inline-block;">
                      <table role="presentation" cellpadding="0" cellspacing="0" border="0"{table_align}>
                        <tr>
                          <td valign="middle" style="padding-right:8px;">
                            <img src="{icon_discord}" width="20" height="20" alt="Discord" style="display:block;width:20px;height:20px;border:0;" />
                          </td>
                          <td valign="middle" style="font-family:{_FONT_STACK};font-size:14px;line-height:20px;font-weight:600;color:#1d1d1f;">
                            Join us on Discord&nbsp;<span style="font-weight:400;color:#6e6e73;">&rarr;</span>
                          </td>
                        </tr>
                      </table>
                    </a>
                  </td>
                </tr>
                <tr>
                  <td align="{td_align}" class="one-card-inner" style="padding:2px 24px 14px 24px;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0"{table_align}>
                      <tr>
                        <td style="padding:{social_first_pad};">
                          <a href="{esc_x}" style="text-decoration:none;display:inline-block;">
                            <img src="{icon_x}" width="18" height="18" alt="X" style="display:block;width:18px;height:18px;border:0;" />
                          </a>
                        </td>
                        <td style="padding:{social_mid_pad};">
                          <a href="{esc_linkedin}" style="text-decoration:none;display:inline-block;">
                            <img src="{icon_li}" width="18" height="18" alt="LinkedIn" style="display:block;width:18px;height:18px;border:0;" />
                          </a>
                        </td>
                        <td style="padding:{social_last_pad};">
                          <a href="{esc_instagram}" style="text-decoration:none;display:inline-block;">
                            <img src="{icon_ig}" width="18" height="18" alt="Instagram" style="display:block;width:18px;height:18px;border:0;" />
                          </a>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td align="{td_align}" class="one-card-inner" style="padding:0 24px 8px 24px;font-family:{_FONT_STACK};font-size:12px;line-height:18px;color:#6e6e73;">
                    <a href="{esc_privacy}" style="color:#6e6e73;text-decoration:underline;">Privacy</a>
                    &nbsp;&middot;&nbsp;
                    <a href="{esc_manage}" style="color:#6e6e73;text-decoration:underline;">Manage emails</a>
                    &nbsp;&middot;&nbsp;
                    <a href="{esc_unsub}" style="color:#6e6e73;text-decoration:underline;">Unsubscribe</a>
                  </td>
                </tr>
                <tr>
                  <td align="{td_align}" class="one-card-inner" style="padding:0 24px 22px 24px;font-family:{_FONT_STACK};font-size:12px;line-height:18px;color:#86868b;">
                    You&rsquo;re receiving this because you signed up for One.<br />
                    Hussh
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
  <meta name="color-scheme" content="light only" />
  <meta name="supported-color-schemes" content="light only" />
  <title>{esc_title}</title>
  <style type="text/css">
    *, *::before, *::after {{ box-sizing: border-box; }}
    body, table, td, p, a {{ -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }}
    table, td {{ mso-table-lspace: 0pt; mso-table-rspace: 0pt; }}
    img {{ -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }}
    @media only screen and (max-width: 600px) {{
      .one-outer-pad {{ padding: 0 !important; background-color: #ffffff !important; }}
      .one-shell {{ width: 100% !important; max-width: 100% !important; border-radius: 0 !important; border: none !important; }}
      .one-gutter {{ padding-left: 24px !important; padding-right: 24px !important; }}
      .one-card-outer {{ padding-left: 12px !important; padding-right: 12px !important; }}
      .one-card-inner {{ padding-left: 12px !important; padding-right: 12px !important; }}
      .one-prompt-inner {{ padding: 16px 18px !important; }}
      .one-headline {{ font-size: 26px !important; line-height: 32px !important; }}
      .one-welcome-wordmark {{ font-size: 48px !important; line-height: 52px !important; }}
      .one-stack-col {{ display: block !important; width: auto !important; max-width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; text-align: left !important; }}
      .one-stack-mascot {{ display: block !important; width: auto !important; max-width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; padding-top: 16px !important; text-align: left !important; }}
      .one-stack-mascot-img {{ margin-left: 0 !important; margin-right: auto !important; }}
    }}
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f5f5f7;color:#1d1d1f;font-family:{_FONT_STACK};-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    {esc_preheader}&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f5f5f7;">
    <tr>
      <td align="center" class="one-outer-pad" style="padding:28px 12px;">
        <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-shell" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e8e8ed;border-radius:16px;overflow:hidden;">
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
        f"Join us on Discord: {DISCORD_URL}\n"
        f"X: {X_URL} | LinkedIn: {LINKEDIN_URL} | Instagram: {INSTAGRAM_URL}\n\n"
        f"Privacy: {origin}/privacy\n"
        f"Manage emails: {manage_url}\n"
        f"Unsubscribe: {unsubscribe_url}\n\n"
        "You're receiving this because you opted in to emails from One.\n"
        "Hussh\n"
    )


def render_collection_email(
    template_key: TemplateKey,
    *,
    one_origin: str,
    manage_url: str,
    unsubscribe_url: str,
) -> RenderedCollectionEmail:
    """Render HTML and plain-text email for any template in the One Email Collection."""
    origin = one_origin.rstrip("/")
    footer_center = _footer_html(
        origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
        align="center",
    )
    footer_left = _footer_html(
        origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
        align="left",
    )

    if template_key == "welcome_option_a":
        subject = "Welcome to One. We're glad you're here."
        preheader = "A little help for everyday life."
        cta_url = f"{origin}/one"
        mark_url = html.escape(f"{origin}/brand/hushh-mark.png", quote=True)
        orbit_url = html.escape(f"{origin}/brand/welcome/pose-01-orbit-welcome.png", quote=True)
        rows = f"""
          <tr>
            <td class="one-card-outer" style="padding:16px 16px 12px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eff6ff;border-radius:14px;">
                <tr>
                  <td align="center" class="one-card-inner" style="padding:34px 24px 10px 24px;">
                    <img src="{mark_url}" width="36" height="36" alt="One" style="display:block;width:36px;height:36px;border:0;border-radius:18px;margin:0 auto;" />
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 2px 24px;font-family:{_FONT_STACK};font-size:14px;line-height:20px;color:#6e6e73;">
                    Welcome to
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner one-welcome-wordmark" style="padding:0 24px 16px 24px;font-family:{_FONT_STACK};font-size:56px;line-height:60px;font-weight:700;letter-spacing:-0.04em;color:#1d1d1f;">
                    One
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 14px 24px;font-family:{_FONT_STACK};font-size:26px;line-height:32px;font-weight:700;letter-spacing:-0.02em;color:#1d1d1f;">
                    A little help for<br />everyday life.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:4px 20px 18px 20px;">
                    <img src="{orbit_url}" width="300" alt="One waving hello" style="display:block;width:300px;max-width:100%;height:auto;border:0;margin:0 auto;" />
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 6px 24px;font-family:{_FONT_STACK};font-size:16px;line-height:24px;font-weight:600;color:#1d1d1f;">
                    Your private Agent, here for you.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 24px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#51545b;">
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
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f6f8fb;border:1px solid #e6ebf2;border-radius:12px;">
                <tr>
                  <td align="center" class="one-card-inner" style="padding:20px 24px 4px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:700;color:#1d1d1f;">
                    Start with a question.
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 20px 24px;font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#51545b;">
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
        )

    if template_key == "welcome_option_b":
        subject = "Good to have you here."
        preheader = "Meet One, your private Agent for everyday life."
        cta_url = f"{origin}/one"
        pose_url = html.escape(f"{origin}/brand/welcome/pose-02-sincere.png", quote=True)
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 24px 40px;">
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              Good to have you here.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#1d1d1f;">
              Meet One, your private Agent for everyday life.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 24px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#51545b;">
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
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ededf0;">
                <tr>
                  <td style="padding-top:22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="font-family:{_FONT_STACK};font-size:15px;line-height:23px;color:#51545b;padding-right:16px;">
                          Happy to have you with us,<br />
                          <strong style="color:#1d1d1f;font-weight:700;">The One team</strong>
                        </td>
                        <td valign="middle" align="right" width="96" class="one-stack-col one-stack-mascot">
                          <img src="{pose_url}" width="84" alt="One greeting you warmly" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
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
        )

    if template_key == "gentle_reminder":
        subject = "A little help, whenever you need it."
        preheader = "Start with one thing you'd like a hand with."
        cta_url = f"{origin}/one"
        mark_url = html.escape(f"{origin}/brand/hushh-mark.png", quote=True)
        pose_url = html.escape(f"{origin}/brand/welcome/pose-03-listening.png", quote=True)
        rows = f"""
          <tr>
            <td align="center" class="one-gutter" style="padding:36px 40px 20px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                <tr>
                  <td valign="middle" style="padding-right:10px;">
                    <img src="{mark_url}" width="32" height="32" alt="One" style="display:block;width:32px;height:32px;border:0;border-radius:16px;" />
                  </td>
                  <td valign="middle" style="font-family:{_FONT_STACK};font-size:30px;line-height:32px;font-weight:700;letter-spacing:-0.03em;color:#1d1d1f;">
                    One
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter" style="padding:0 40px 18px 40px;">
              <img src="{pose_url}" width="94" alt="One listening attentively" style="display:block;width:94px;height:auto;border:0;margin:0 auto;" />
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter one-headline" style="padding:0 40px 12px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              Whenever you&rsquo;re ready.
            </td>
          </tr>
          <tr>
            <td align="center" class="one-gutter" style="padding:0 40px 24px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="width:100%;max-width:380px;margin:0 auto;">
                <tr>
                  <td align="center" style="font-family:{_FONT_STACK};font-size:16px;line-height:24px;color:#51545b;">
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
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f6f8fb;border:1px solid #e6ebf2;border-radius:12px;">
                <tr>
                  <td align="center" class="one-card-inner" style="padding:18px 24px 4px 24px;font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;">
                    Try asking
                  </td>
                </tr>
                <tr>
                  <td align="center" class="one-card-inner" style="padding:0 24px 18px 24px;font-family:{_FONT_STACK};font-size:16px;line-height:23px;font-weight:600;color:#1d1d1f;">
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
        )

    if template_key == "feature_mail":
        subject = "A little help with your next reply."
        preheader = "Tell One what to say. Get a draft to review."
        cta_url = f"{origin}/one/email"
        icon_mail = html.escape(f"{origin}/brand/welcome/icon-mail.png", quote=True)
        pose_url = html.escape(f"{origin}/brand/welcome/pose-04-typing.png", quote=True)
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {_eyebrow_badge_html(icon_url=icon_mail, label="Mail", color="#c83b5e")}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              Find the right words.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#3a3a3f;">
              Tell One what you want to say, and get a draft to&nbsp;review.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #e5e7eb;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;margin-bottom:8px;">
                            For example
                          </div>
                          <div style="background-color:#eef5ff;border-radius:10px;padding:10px 14px;font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:500;color:#1d1d1f;margin-bottom:10px;">
                            &ldquo;Ask for more time.&rdquo;
                          </div>
                          <div style="background-color:#f6f8fb;border:1px solid #e6ebf2;border-radius:10px;padding:12px 14px;">
                            <div style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#6e6e73;margin-bottom:4px;">
                              One&rsquo;s draft
                            </div>
                            <div style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#1d1d1f;">
                              Could I send this tomorrow? Thanks for your&nbsp;patience.
                            </div>
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_url}" width="84" alt="One typing a reply" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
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
        )

    if template_key == "product_highlights":
        subject = "A few things to try with One."
        preheader = "Mail, money, and more. Start with what matters to you."
        cta_url = f"{origin}/one"
        orbit_url = html.escape(f"{origin}/brand/welcome/pose-06-orbit-highlights.png", quote=True)
        loc_url = html.escape(f"{origin}/one/location", quote=True)
        mail_url = html.escape(f"{origin}/one/email", quote=True)
        fin_url = html.escape(f"{origin}/one", quote=True)
        rows = f"""
          <tr>
            <td align="left" class="one-gutter" style="padding:36px 40px 22px 40px;">
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 10px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              More ways One can help.
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 20px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:24px;color:#51545b;">
              Start with what matters to you.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 22px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #e5e7eb;border-radius:14px;">
                <tr>
                  <td align="center" style="padding:18px 16px;">
                    <img src="{orbit_url}" width="280" alt="More ways One can help" style="display:block;width:280px;max-width:100%;height:auto;border:0;margin:0 auto;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 24px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" style="padding:12px 0;border-bottom:1px solid #ededf0;">
                    <a href="{loc_url}" style="text-decoration:none;display:block;">
                      <div style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#1d1d1f;margin-bottom:3px;">Location&nbsp;<span style="font-weight:400;color:#6e6e73;">&rarr;</span></div>
                      <div style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#51545b;">Share where you are with people you trust.</div>
                    </a>
                  </td>
                </tr>
                <tr>
                  <td align="left" style="padding:12px 0;border-bottom:1px solid #ededf0;">
                    <a href="{mail_url}" style="text-decoration:none;display:block;">
                      <div style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#1d1d1f;margin-bottom:3px;">Mail&nbsp;<span style="font-weight:400;color:#6e6e73;">&rarr;</span></div>
                      <div style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#51545b;">Find the words for your next reply.</div>
                    </a>
                  </td>
                </tr>
                <tr>
                  <td align="left" style="padding:12px 0;">
                    <a href="{fin_url}" style="text-decoration:none;display:block;">
                      <div style="font-family:{_FONT_STACK};font-size:16px;line-height:22px;font-weight:700;color:#1d1d1f;margin-bottom:3px;">Finance&nbsp;<span style="font-weight:400;color:#6e6e73;">&rarr;</span></div>
                      <div style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;color:#51545b;">Understand your money in plain English.</div>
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
        )

    spec = _SPECIALIST_SPECS.get(template_key)
    if spec is None:
        raise ValueError(f"Unsupported One Email Collection template: {template_key}")

    cta_url = f"{origin}{spec.cta_path}"
    icon_url = html.escape(f"{origin}/brand/welcome/{spec.icon_file}", quote=True)
    pose_url = html.escape(f"{origin}/brand/welcome/{spec.pose_file}", quote=True)
    esc_body = html.escape(spec.body)
    esc_prompt = html.escape(spec.prompt)
    esc_pose_alt = html.escape(spec.pose_alt, quote=True)
    headline_plain = spec.headline.replace("<br>", " ").replace("<br />", " ")

    eyebrow_badge = _eyebrow_badge_html(
        icon_url=icon_url,
        label=spec.eyebrow,
        color=spec.eyebrow_color,
        dark_surface=spec.navy_header,
    )

    if spec.navy_header:
        header_rows = f"""
          <tr>
            <td class="one-card-outer" style="padding:16px 16px 24px 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0f2a42;border-radius:14px;">
                <tr>
                  <td align="left" class="one-card-inner" style="padding:28px 24px 18px 24px;">
                    {_wordmark_left_html(origin, dark=True)}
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
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {eyebrow_badge}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              {spec.headline}
            </td>
          </tr>"""

    rows = f"""{header_rows}
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#3a3a3f;">
              {esc_body}
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #e5e7eb;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;margin-bottom:6px;">
                            Try asking
                          </div>
                          <div style="font-family:{_FONT_STACK};font-size:17px;line-height:24px;font-weight:600;color:#1d1d1f;">
                            {esc_prompt}
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_url}" width="84" alt="{esc_pose_alt}" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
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
    )


@dataclass(frozen=True, slots=True)
class _ReminderVisualSpec:
    eyebrow: str
    eyebrow_color: str
    icon_file: str
    pose_file: str
    pose_alt: str


@dataclass(frozen=True, slots=True)
class RenderedLifecycleEmail:
    subagent_key: str
    trigger_key: str
    subject: str
    preheader: str
    html_body: str
    text_body: str
    cta_url: str


@dataclass(frozen=True, slots=True)
class CoalescedReminderItem:
    subagent_key: str
    section_label: str
    summary: str
    cta_path: str


_REMINDER_VISUAL_SPECS: dict[str, _ReminderVisualSpec] = {
    "location": _ReminderVisualSpec(
        eyebrow="Location",
        eyebrow_color="#1e73e8",
        icon_file="icon-location.png",
        pose_file="pose-06-open.png",
        pose_alt="One helping you manage your Location update",
    ),
    "mail": _ReminderVisualSpec(
        eyebrow="Mail",
        eyebrow_color="#c83b5e",
        icon_file="icon-mail.png",
        pose_file="pose-04-typing.png",
        pose_alt="One keeping your draft ready",
    ),
    "calendar": _ReminderVisualSpec(
        eyebrow="Calendar",
        eyebrow_color="#1e73e8",
        icon_file="icon-calendar.png",
        pose_file="pose-04-typing.png",
        pose_alt="One helping you keep your week organized",
    ),
    "finance": _ReminderVisualSpec(
        eyebrow="Finance",
        eyebrow_color="#0f766e",
        icon_file="icon-finance.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One holding your Finance review ready",
    ),
    "files": _ReminderVisualSpec(
        eyebrow="Documents",
        eyebrow_color="#2563eb",
        icon_file="icon-files.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One holding your document review ready",
    ),
    "consent": _ReminderVisualSpec(
        eyebrow="Privacy & Access",
        eyebrow_color="#3f51b5",
        icon_file="icon-consent.png",
        pose_file="pose-02-sincere.png",
        pose_alt="One keeping your access decisions clear",
    ),
    "connect": _ReminderVisualSpec(
        eyebrow="Advisor",
        eyebrow_color="#7c4dff",
        icon_file="icon-connect.png",
        pose_file="pose-01-wave.png",
        pose_alt="One helping with your trusted connections",
    ),
    "wallet": _ReminderVisualSpec(
        eyebrow="Wallet",
        eyebrow_color="#c88214",
        icon_file="icon-wallet.png",
        pose_file="pose-05-tablet.png",
        pose_alt="One keeping your Wallet cards ready",
    ),
    "memory": _ReminderVisualSpec(
        eyebrow="Memory",
        eyebrow_color="#d96b27",
        icon_file="icon-memory.png",
        pose_file="pose-03-listening.png",
        pose_alt="One holding your private Memory notes ready",
    ),
    "career": _ReminderVisualSpec(
        eyebrow="Career",
        eyebrow_color="#334155",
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
) -> RenderedLifecycleEmail:
    """Render a single zero-repetition, responsive reminder email in the One design system."""
    visual = _REMINDER_VISUAL_SPECS.get(subagent_key)
    if visual is None:
        raise ValueError(f"Unsupported reminder subagent: {subagent_key!r}")

    origin = one_origin.rstrip("/")
    clean_path = cta_path if cta_path.startswith("/") else f"/{cta_path}"
    cta_url = f"{origin}{clean_path}"
    icon_url = html.escape(f"{origin}/brand/welcome/{visual.icon_file}", quote=True)
    pose_url = html.escape(f"{origin}/brand/welcome/{visual.pose_file}", quote=True)
    eyebrow_badge = _eyebrow_badge_html(
        icon_url=icon_url,
        label=visual.eyebrow,
        color=visual.eyebrow_color,
    )
    footer_left = _footer_html(
        origin=origin,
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
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 10px 40px;">
              {eyebrow_badge}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              {esc_headline}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 22px 40px;font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#3a3a3f;">
              {esc_body}
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #e5e7eb;border-radius:14px;">
                <tr>
                  <td class="one-prompt-inner" style="padding:20px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" align="left" class="one-stack-col" style="padding-right:18px;">
                          <div style="font-family:{_FONT_STACK};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;margin-bottom:6px;">
                            {esc_ctx_label}
                          </div>
                          <div style="font-family:{_FONT_STACK};font-size:17px;line-height:24px;font-weight:600;color:#1d1d1f;">
                            {esc_ctx_detail}
                          </div>
                        </td>
                        <td valign="middle" align="right" width="92" class="one-stack-col one-stack-mascot">
                          <img src="{pose_url}" width="84" alt="{esc_pose_alt}" class="one-stack-mascot-img" style="display:block;width:84px;max-width:84px;height:auto;border:0;margin-left:auto;" />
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
    )


def render_coalesced_lifecycle_reminder_email(
    *,
    items: list[CoalescedReminderItem],
    one_origin: str,
    manage_url: str,
    unsubscribe_url: str,
) -> RenderedLifecycleEmail:
    """Collapse 2+ due non-urgent items into one calm, zero-repetition summary email."""
    if not items:
        raise ValueError("Coalesced reminder email requires at least one item")

    origin = one_origin.rstrip("/")
    count = len(items)
    subject = f"{count} things waiting where you left off in One."
    preheader = "Pick up right where you paused whenever you're ready."
    cta_url = f"{origin}/one"
    pose_url = html.escape(f"{origin}/brand/welcome/pose-03-listening.png", quote=True)
    footer_left = _footer_html(
        origin=origin,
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
        border_css = "border-bottom:1px solid #ededf0;" if idx < count - 1 else ""
        row_blocks.append(
            f"""
                <tr>
                  <td align="left" style="padding:14px 0;{border_css}">
                    <a href="{esc_url}" style="text-decoration:none;display:block;">
                      <div style="font-family:{_FONT_STACK};font-size:15px;line-height:22px;font-weight:700;color:#1d1d1f;margin-bottom:3px;">
                        {esc_label}&nbsp;<span style="font-weight:400;color:#6e6e73;">&rarr;</span>
                      </div>
                      <div style="font-family:{_FONT_STACK};font-size:14px;line-height:21px;color:#51545b;">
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
              {_wordmark_left_html(origin)}
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline" style="padding:0 40px 14px 40px;font-family:{_FONT_STACK};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">
              Pick up where you left off.
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 22px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="middle" align="left" class="one-stack-col" style="font-family:{_FONT_STACK};font-size:16px;line-height:25px;color:#3a3a3f;padding-right:16px;">
                    You have {count} items paused in One. Jump back into any of them with a single tap.
                  </td>
                  <td valign="middle" align="right" width="90" class="one-stack-col one-stack-mascot">
                    <img src="{pose_url}" width="80" alt="One waiting to help" class="one-stack-mascot-img" style="display:block;width:80px;max-width:80px;height:auto;border:0;margin-left:auto;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="one-gutter" style="padding:0 40px 26px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #e5e7eb;border-radius:14px;">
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
    )
