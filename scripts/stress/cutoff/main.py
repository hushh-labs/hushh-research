# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Private Cloud Run receiver for one disposable project's budget and expiry."""

import base64
import json
import os
import re
import time
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def metadata(key: str) -> str:
    request = Request(
        f"http://metadata.google.internal/computeMetadata/v1/{key}",
        headers={"Metadata-Flavor": "Google"},
    )
    with urlopen(request, timeout=5) as response:
        return response.read().decode()


def teardown(project: str, region: str) -> bool:
    token = json.loads(metadata("instance/service-accounts/default/token"))[
        "access_token"
    ]
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    location = f"projects/{project}/locations/{region}"
    targets = [
        f"https://run.googleapis.com/v2/{location}/services/{name}"
        for name in (
            "sandbox-edge-gateway-stress",
            "consent-protocol-stress",
            "hussh-stress-stub",
            "stub-model-responder",
        )
    ] + [
        f"https://cloudtasks.googleapis.com/v2/{location}/queues/hussh-sandbox-schedules-stress",
        f"https://container.googleapis.com/v1/{location}/clusters/hussh-stress-sandbox",
        f"https://container.googleapis.com/v1/{location}/clusters/hussh-one-sandbox-stress",
        f"https://sqladmin.googleapis.com/sql/v1beta4/projects/{project}/instances/hussh-stress-pg",
    ]
    complete = True
    for url in targets:
        try:
            with urlopen(Request(url, method="DELETE", headers=headers), timeout=8):
                pass
        except HTTPError as exc:
            if exc.code != 404:
                complete = False
        except (OSError, HTTPException):
            complete = False

    # Always attempt the independent spend stop, even if a deletion failed.
    unlink = Request(
        f"https://cloudbilling.googleapis.com/v1/projects/{project}/billingInfo",
        data=b'{"billingAccountName":""}',
        method="PUT",
        headers=headers,
    )
    with urlopen(unlink, timeout=8) as response:
        state = json.load(response)
        return (
            complete
            and not state.get("billingEnabled")
            and not state.get("billingAccountName")
        )


def handle(path: str, body: bytes) -> int:
    project = os.environ["STRESS_PROJECT_ID"]
    region = os.environ["STRESS_REGION"]
    if (
        not re.fullmatch(r"hussh-stress-[a-z0-9][a-z0-9-]{2,30}", project)
        or "hushh-pda" in project
        or not re.fullmatch(r"[a-z]+-[a-z]+[0-9]+", region)
        or metadata("project/project-id") != project
    ):
        return 403

    if path == "/deadline":
        if time.time() < int(os.environ["STRESS_EXPIRES_AT"]):
            return 503
    elif path == "/budget":
        message = json.loads(body)["message"]
        event = json.loads(base64.b64decode(message["data"], validate=True))
        if (
            event["budgetDisplayName"] != f"{project}-cap-500usd"
            or event["currencyCode"] != "USD"
            or event["budgetAmount"] != 500
            or not (500 <= event["costAmount"] < float("inf"))
        ):
            return 204
    else:
        return 404
    return 204 if teardown(project, region) else 503


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 <= size <= 65536:
                self.send_error(413)
                return
            status = handle(self.path, self.rfile.read(size))
        except (KeyError, ValueError, TypeError):
            status = 400
        except (OSError, HTTPException):
            status = 503
        self.send_response(status)
        self.end_headers()


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", int(os.environ["PORT"])), Receiver).serve_forever()
