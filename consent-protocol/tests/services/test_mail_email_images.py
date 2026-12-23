"""The pictures of an email, fetched without the owner's device. No network is used."""

import base64

import httpx
import pytest
from pydantic import ValidationError

from hushh_mcp.services.mail_email_images import EmailImages, email_images
from hushh_mcp.services.mcp_public_http import PublicMcpTransport, UnsafeMcpEndpoint

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 20
SHOP = "https://img.shop.test"


class Sender(httpx.AsyncBaseTransport):
    def __init__(self, answers):
        self.answers, self.asked, self.closed = answers, [], False

    async def handle_async_request(self, request):
        self.asked.append(request)
        status, headers, body = self.answers[str(request.url)]
        return httpx.Response(status, headers=headers, stream=httpx.ByteStream(body))

    async def aclose(self):
        self.closed = True


async def test_a_picture_comes_back_and_says_nothing_about_the_owner():
    sender = Sender(
        {f"{SHOP}/a.png?u=1": (200, {"set-cookie": "id=1", "content-type": "text/plain"}, PNG)}
    )
    found = await email_images([f"{SHOP}/a.png?u=1#top"] * 2, sender)
    assert found == {
        f"{SHOP}/a.png?u=1#top": "data:image/png;base64," + base64.b64encode(PNG).decode()
    }
    [asked] = sender.asked
    assert set(asked.headers) == {"host", "accept", "user-agent"} and sender.closed


@pytest.mark.parametrize(
    "body",
    [b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"<html>", b"", b"RIFF0000WAVE"],
)
async def test_only_a_real_picture_is_passed_on(body):
    sender = Sender({f"{SHOP}/a": (200, {"content-type": "image/png"}, body)})
    assert await email_images([f"{SHOP}/a"], sender) == {}


async def test_one_that_fails_does_not_hide_the_others_and_redirects_are_bounded():
    sender = Sender(
        {
            f"{SHOP}/gone": (404, {}, b""),
            f"{SHOP}/moved": (302, {"location": "http://cdn.shop.test/b.png"}, b""),
            "https://cdn.shop.test/b.png": (200, {}, PNG),
            f"{SHOP}/loop": (302, {"location": "/loop"}, b""),
        }
    )
    found = await email_images([f"{SHOP}/{n}" for n in ("gone", "moved", "loop", "raises")], sender)
    assert list(found) == [f"{SHOP}/moved"]
    assert sum(str(r.url).endswith("/loop") for r in sender.asked) == 4


async def test_a_slow_server_does_not_use_up_the_time_of_pictures_still_waiting(monkeypatch):
    import asyncio

    from hushh_mcp.services import mail_email_images

    class Slow(Sender):
        async def handle_async_request(self, request):
            await asyncio.sleep(0.14)
            return await super().handle_async_request(request)

    monkeypatch.setattr(mail_email_images, "_SECONDS", 0.2)
    urls = [f"{SHOP}/{n}" for n in range(8)]
    assert list(await email_images(urls, Slow(dict.fromkeys(urls, (200, {}, PNG))))) == urls


@pytest.mark.parametrize(
    "url",
    [
        "https://127.0.0.1/a.png?x=1",
        "https://169.254.169.254/latest?x=1",
        "https://metadata.google.internal/a?x=1",
        "https://user:pass@shop.test/a?x=1",
        "https://shop.test:8443/a?x=1",
        "http://shop.test/a?x=1",
    ],
)
async def test_a_query_opens_nothing_but_the_public_internet(url):
    transport = PublicMcpTransport(allow_query=True)
    with pytest.raises(UnsafeMcpEndpoint):
        await transport.handle_async_request(httpx.Request("GET", url))
    # A connector address still may not have one.
    with pytest.raises(UnsafeMcpEndpoint):
        await PublicMcpTransport().handle_async_request(
            httpx.Request("GET", "https://shop.test/a?x=1")
        )


async def test_a_redirect_to_a_private_address_is_refused(monkeypatch):
    real = PublicMcpTransport(allow_query=True)
    reached = []

    class Pool:
        async def handle_async_request(self, request):
            import httpcore

            reached.append(bytes(request.url.host))
            return httpcore.Response(302, headers=[(b"location", b"https://10.0.0.1/a.png")])

        async def aclose(self):
            pass

    real._pool = Pool()
    assert await email_images([f"{SHOP}/a.png?u=1"], real) == {}
    assert reached == [b"img.shop.test"]


def test_what_may_be_asked_for():
    assert EmailImages.model_validate_json('{"urls": ["https://a.test/x"]}').urls
    for body in ('{"urls": []}', '{"urls": ["http://a.test/x"]}', '{"urls": ["file:///etc"]}',
                 '{"urls": ["https://a.test/x"], "account": "a"}'):  # fmt: skip
        with pytest.raises(ValidationError):
            EmailImages.model_validate_json(body)
    with pytest.raises(ValidationError):
        EmailImages(urls=["https://a.test/x"] * 9)


async def test_the_route_answers_only_the_owner(monkeypatch):
    from unittest.mock import AsyncMock

    from fastapi import FastAPI

    from api.routes.one import pod_mail_followups as route

    monkeypatch.setattr(route, "_door", AsyncMock(return_value={"consent_token": "t"}))
    monkeypatch.setattr(route, "email_images", AsyncMock(return_value={"https://a.test/x": "p"}))
    app = FastAPI()
    app.include_router(route.router)

    async def ask(*owners):
        monkeypatch.setattr(route, "_admit", AsyncMock(side_effect=list(owners)))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://t") as c:
            return await c.post(
                "/api/one/pod/gmail/followups/images", json={"urls": ["https://a.test/x"]}
            )

    answer = await ask("owner", "owner")
    assert answer.json() == {"images": {"https://a.test/x": "p"}}
    assert "no-store" in answer.headers["cache-control"]
    assert (await ask("owner", "someone else")).status_code == 403
