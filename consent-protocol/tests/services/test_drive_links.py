"""Only a link that is exactly one Google file counts. Everything else in an email is words."""

from __future__ import annotations

import pytest

from hushh_mcp.services.drive_links import drive_file, drive_links

ID = "1NotesLaunchSyncAbCdEfGhIjKlMnOpQr"


@pytest.mark.parametrize(
    ("url", "kind"),
    [
        (f"https://docs.google.com/document/d/{ID}/edit?usp=meet_tnfm_email", "document"),
        (f"https://docs.google.com/document/u/1/d/{ID}/edit#heading=h.1", "document"),
        (f"https://docs.google.com/spreadsheets/d/{ID}/edit?gid=0", "spreadsheet"),
        (f"https://docs.google.com/presentation/d/{ID}", "presentation"),
        (f"https://drive.google.com/file/d/{ID}/view?usp=drive_web", "file"),
        (f"https://drive.google.com/open?id={ID}&usp=drive_copy", "file"),
        (f"https://DRIVE.google.com:443/file/d/{ID}/view", "file"),
    ],
)
def test_a_google_file_link_gives_its_kind_and_id(url, kind):
    assert drive_file(url) == (kind, ID)


@pytest.mark.parametrize(
    "url",
    [
        f"https://docs.google.com.evil.example/document/d/{ID}/edit",
        f"https://evil.example/docs.google.com/document/d/{ID}/edit",
        f"https://docs.google.com@evil.example/document/d/{ID}/edit",
        f"https://owner@docs.google.com/document/d/{ID}/edit",
        f"https://docs-google.com/document/d/{ID}/edit",
        f"https://drive.google.com.evil.example/file/d/{ID}/view",
        f"https://my-drive.google.com/open?id={ID}",
        f"https://docs.google.com:8443/document/d/{ID}/edit",
        f"https://docs.google.com:bad/document/d/{ID}/edit",
        f"https://docs.google.com\\@evil.example/document/d/{ID}/edit",
        f"https://docs.google.com/document/d/{ID}/edit\nhttps://evil.example",
        f"https://docs.goo\tgle.com/document/d/{ID}/edit",
        f"http://docs.google.com/document/d/{ID}/edit",
        f"javascript://docs.google.com/document/d/{ID}/edit",
        # An address that only leads to a Google file is never followed to find out.
        f"https://www.google.com/url?q=https://docs.google.com/document/d/{ID}/edit",
        # Not one file: a folder, a form, a published page, a search, a repeated or bad id.
        f"https://drive.google.com/drive/folders/{ID}",
        f"https://docs.google.com/forms/d/{ID}/viewform",
        "https://docs.google.com/document/d/e/2PACX-1vAbCdEfGhIjKlMnOpQr/pub",
        f"https://docs.google.com/document/d/{ID}/../../../forms",
        f"https://drive.google.com/open?id={ID}&id={ID}x",
        f"https://drive.google.com/open?id={ID}&id=",
        f"https://drive.google.com/open?id={ID}&resourcekey=abc",
        f"https://drive.google.com/file/d/{ID}/view?resourceKey=",
        f"https://docs.google.com/document/d/{ID}/edit?usp=sharing&resource%6Bey=abc",
        "https://drive.google.com/open?id=short",
        "https://drive.google.com/open",
        "https://meet.google.com/abc-defg-hij",
        "https://www.figma.com/file/AbCdEfGhIjKlMnOpQrStUv/Mockups",
        f"https://docs.google.com/document/d/{ID}/edit?x=" + "a" * 2_048,
        None,
        {"url": ID},
    ],
)
def test_anything_else_is_not_a_drive_link(url):
    assert drive_file(url) is None


def _row(*links, subject="Launch sync"):
    return {
        "subject": subject,
        "extracted_links": [{"text": text, "url": url} for text, url in links],
    }


def test_the_same_file_counts_once_and_only_the_first_three_are_kept():
    urls = [f"https://docs.google.com/document/d/{ID}{n}/edit" for n in range(5)]
    rows = [_row(("Notes", urls[0]), ("Again", urls[0])), _row(*(("More", url) for url in urls))]
    found = drive_links(rows)
    assert [one["file_id"] for one in found] == [f"{ID}{n}" for n in range(3)]
    assert found[0] == {"title": "Notes", "kind": "document", "file_id": f"{ID}0"}


def test_a_title_is_one_short_line_and_never_shows_an_address():
    url = f"https://docs.google.com/document/d/{ID}/edit"
    [shared] = drive_links([_row(("Notes for\nneelam.rao@example.com " + "x" * 200, url))])
    assert shared["title"].startswith("Notes for n… (example.com) x")
    assert len(shared["title"]) <= 80
    # A bare address says nothing, so the email's own subject names the file.
    [bare] = drive_links([_row((url, url), subject="Plan from ana@example.com")])
    assert bare["title"] == "Plan from a… (example.com)"


def test_emails_without_usable_links_give_nothing():
    rows = [{"subject": "Hi"}, {"extracted_links": "text"}, {"extracted_links": [None, "x"]}, "row"]
    assert drive_links(rows) == []
