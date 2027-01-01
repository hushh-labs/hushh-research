"""Public checks for the 26.12.19 maintenance window."""

import http.client
import json
import re
from pathlib import Path
import subprocess
import sys
import time

if __package__:
    from . import maintenance_target as cfg
else:
    import maintenance_target as cfg

SESSION = "/api/account/session-status"
CLOSED_LIMIT = 60
# Restoring tags cold-starts the hidden stage copy, which takes up to 90 seconds.
SWITCH_LIMIT = 240


def configure_hosts(tags):
    global API, WEB, WEB_REDIRECTS, ORIGINS, POD_HOSTS
    target = cfg.current
    API, WEB, WEB_REDIRECTS = target.api, target.web, target.web_redirects
    ORIGINS = ("app://localhost", "capacitor://localhost", "https://localhost") + tuple(
        "https://" + host for host in WEB + WEB_REDIRECTS if not host.endswith(".run.app")
    )
    if any(not re.fullmatch("[a-z0-9][a-z0-9-]{0,62}", tag) for tag in tags):
        raise SystemExit("Invalid probe tag")
    POD_HOSTS = (target.numbered, target.hashed, *(tag + "---" + target.hashed for tag in tags))


configure_hosts(("stage",))
VAULT_PATHS = (
    "/db/vault/check",
    "/db/vault/get",
    "/db/vault/bootstrap-state",
    "/db/vault/pre-vault-state",
)
STORAGE = "/api/one/pod/storage-gateway/maintenance-probe"
NOTICE = (
    "One is temporarily unavailable. SOS and live location are off. "
    "If you need emergency help, call local emergency services now."
)


def _probe(
    deadline,
    host,
    path,
    *,
    method="GET",
    origin=None,
    opened=False,
    transitioning=False,
    redirect_roots=(),
):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return False
    media = "text/html" if path == "/" else "application/json"
    headers = {"Accept": media, "Cache-Control": "no-cache"}
    if origin:
        headers["Origin"] = origin
    connection = http.client.HTTPSConnection(host, timeout=min(10, remaining))
    try:
        vault = path in VAULT_PATHS
        if vault:
            headers["Content-Type"] = "application/json"
            connection.request("POST", path, body=b"{}", headers=headers)
        else:
            connection.request(method, path, headers=headers)
        result = connection.getresponse()
        if redirect_roots and result.status in (301, 308):
            location = result.getheader("Location")
            body = result.read(4096)
            return (
                location in redirect_roots
                and result.getheader("Content-Encoding") in (None, "identity")
                and result.getheader("Content-Length") in (None, str(len(body)))
                and (len(body) < 4096 or result.isclosed())
                and "404" not in result.reason
                and b"404" not in body
            )
        if vault:
            # The installed iPhone reads the error text, not random transport IDs.
            if (
                200 <= result.status < 300
                or result.status == 404
                or "404" in result.reason
            ):
                raise SystemExit("Unsafe vault response during maintenance")
            body = result.read(4097)
            if b"404" in body:
                raise SystemExit("Unsafe vault response body")
            if len(body) > 4096 or result.getheader("Content-Encoding") not in (
                None,
                "identity",
            ):
                return False
            if result.status == 401:
                return opened
        elif opened:
            return result.status == 401
        if (
            result.status != 503
            or result.getheader("Retry-After") != "60"
            or (result.getheader("Content-Type") or "").split(";")[0] != media
            or "no-store" not in (result.getheader("Cache-Control") or "")
        ):
            return False
        if origin and (
            result.getheader("Access-Control-Allow-Origin") != origin
            or result.getheader("Access-Control-Allow-Credentials") != "true"
        ):
            return False
        if not vault:
            body = result.read(4097)
            if len(body) > 4096 or b"404" in body or "404" in result.reason:
                return False
        if method == "HEAD":
            return not body
        if media == "text/html":
            return NOTICE.encode() in body
        detail = {"code": "MAINTENANCE", "message": NOTICE}
        try:
            valid = json.loads(body) == {**detail, "detail": detail}
        except ValueError:
            valid = False
        return valid and (not opened or transitioning)
    finally:
        connection.close()


def _probe_web_redirect(deadline, host):
    roots = tuple(f"https://{target}/" for target in WEB if not target.endswith(".run.app"))
    return host in WEB_REDIRECTS and _probe(deadline, host, "/", redirect_roots=roots)


def probe_notice(name, tag, url):
    if name not in ("consent-protocol", "hushh-webapp") or not re.fullmatch(
        "[a-z0-9][a-z0-9-]{0,62}", tag
    ):
        raise SystemExit("Maintenance blocked: invalid notice tag or service")
    host = tag + "---" + cfg.current.hashed.replace("consent-protocol", name, 1)
    if url != f"https://{host}":
        raise SystemExit("Maintenance blocked: notice tag address drift")
    path = SESSION if name == "consent-protocol" else "/"
    deadline = time.monotonic() + 45
    for attempt in range(4):
        try:
            if _probe(deadline, host, path):
                return
        except (OSError, http.client.HTTPException, ValueError):
            pass
        if attempt < 3:
            time.sleep(2**attempt)
    raise SystemExit(
        f"Maintenance blocked: {name} notice did not serve maintenance 503"
    )


def vault_round(deadline, *, opened, transitioning=False):
    ready = True
    for host in (API, *POD_HOSTS):
        for path in VAULT_PATHS:
            if not _probe(
                deadline, host, path, opened=opened, transitioning=transitioning
            ):
                ready = False
    return ready


def _closed(deadline):
    return (
        vault_round(deadline, opened=False)
        and all(_probe(deadline, API, SESSION, origin=origin) for origin in ORIGINS)
        and all(_probe(deadline, host, "/") for host in WEB)
        and all(
            _probe_web_redirect(deadline, host) and _probe(deadline, host, SESSION)
            for host in WEB_REDIRECTS
        )
        and all(
            _probe(deadline, host, STORAGE, method=method)
            for host in POD_HOSTS
            for method in ("GET", "HEAD", "PUT", "POST", "DELETE")
        )
    )


def _vault_open(deadline):
    return vault_round(deadline, opened=True)


def _open(deadline):
    if not _vault_open(deadline) or not _probe(deadline, API, SESSION, opened=True):
        return False
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return False
    command = [
        sys.executable,
        "scripts/ops/verify_passkey_domain_associations.py",
        "--origin",
        "https://" + WEB[0],
    ]
    if cfg.current.passkey_associations:
        ios_app_id, android_package, android_fingerprints = (
            cfg.current.passkey_associations
        )
        command.extend(
            [
                "--ios-app-id",
                ios_app_id,
                "--android-package",
                android_package,
                "--android-cert-fingerprints",
                android_fingerprints,
            ]
        )
    else:
        command.extend(["--project", cfg.current.project])
    result = subprocess.run(
        command,
        timeout=min(45, remaining),
        check=False,
    )
    return result.returncode == 0


def _stable(check):
    deadline = time.monotonic() + 600
    since = None
    while time.monotonic() < deadline:
        try:
            clean = check(deadline)
        except (
            OSError,
            http.client.HTTPException,
            ValueError,
            subprocess.TimeoutExpired,
        ):
            clean = False
        now = time.monotonic()
        if now > deadline:
            break
        if not clean:
            since = None
        elif since is None:
            since = now
        elif now - since >= 60:
            print(f"Public {check.__name__[1:]} checks passed for {now - since:.1f}s")
            return
        time.sleep(min(5, deadline - now))
    raise SystemExit(
        f"Maintenance blocked: public {check.__name__[1:]} checks did not stabilize"
    )


def poll_closed(plan):
    _stable(_closed)


def poll_open(plan):
    _stable(_open)


def poll_vault_open():
    _stable(_vault_open)


def start_watch(directory):
    directory.mkdir(mode=0o700)
    subprocess.Popen(
        [sys.executable, __file__, str(directory), cfg.current.name, *(host.split("---", 1)[0] for host in POD_HOSTS[2:])],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    check_watch(directory)


def watch_vault(directory):
    last = time.monotonic()
    try:
        while not (directory / "stop").exists():
            transitioning = (
                not (directory / "closed").exists() or (directory / "opening").exists()
            )
            limit = SWITCH_LIMIT if transitioning else CLOSED_LIMIT
            expires = last + limit
            try:
                clean = vault_round(
                    min(expires, time.monotonic() + 45),
                    opened=transitioning,
                    transitioning=transitioning,
                )
            except (OSError, http.client.HTTPException, ValueError):
                clean = False
            now = time.monotonic()
            if now >= expires:
                raise SystemExit(f"No clean vault round in {limit} seconds")
            if clean:
                (directory / ("switching" if transitioning else "healthy")).touch()
                last, expires = now, now + limit
            time.sleep(min(5, expires - now))
        (directory / "done").touch()
    except BaseException:
        (directory / "failed").touch()
        raise


def check_watch(directory, *, finish=False):
    if finish:
        (directory / "stop").touch()
    for _ in range(60):
        if (directory / "failed").exists():
            raise SystemExit("Unsafe vault response while closed")
        closed = (directory / "closed").exists() and not (directory / "opening").exists()
        healthy = directory / ("healthy" if closed else "switching")
        if healthy.exists():
            if time.time() - healthy.stat().st_mtime >= (CLOSED_LIMIT if closed else SWITCH_LIMIT):
                raise SystemExit("Vault checks stalled")
            if not finish or (directory / "done").exists():
                return
        time.sleep(1)
    raise SystemExit("Missing vault checks")


if __name__ == "__main__":
    cfg.configure(["watch", "--target", sys.argv[2]])
    configure_hosts(sys.argv[3:])
    watch_vault(Path(sys.argv[1]))
