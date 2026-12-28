#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Optional immutable dependency snapshots. Only an isolated trusted seeder has create IAM."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.parse
import zipfile
from pathlib import Path

WEB = "hushh-webapp"
MCP = "packages/hushh-mcp"
ANDROID = f"{WEB}/android"
LOCKS = {f"{WEB}/package-lock.json": "web", f"{MCP}/package-lock.json": "mcp"}
INPUTS = {
    "web": (f"{WEB}/package-lock.json", f"{WEB}/package.json"),
    "mcp": (f"{MCP}/package-lock.json", f"{MCP}/package.json"),
    "uv": ("consent-protocol/uv.lock", "consent-protocol/pyproject.toml"),
    "mypy": ("consent-protocol/uv.lock", "consent-protocol/pyproject.toml"),
    "gradle": (
        f"{WEB}/package-lock.json",
        *(
            f"{ANDROID}/{name}"
            for name in (
                "build.gradle",
                "settings.gradle",
                "variables.gradle",
                "app/build.gradle",
                "app/capacitor.build.gradle",
                "capacitor.settings.gradle",
                "gradle/wrapper/gradle-wrapper.properties",
            )
        ),
    ),
}
INPUTS["next"] = (*INPUTS["web"], f"{WEB}/next.config.ts")
MAX_BYTES = 768 * 1024**2
MAX_EXPANDED = 3 * 1024**3
MAX_FILES = 150_000


def location(kind, repo, home):
    return {
        "web": home / ".npm/_cacache",
        "mcp": home / ".npm/_cacache",
        "uv": home / ".cache/uv",
        "mypy": repo / "consent-protocol/.mypy_cache",
        "gradle": home / ".gradle/caches/modules-2",
        "next": repo / WEB / ".next/cache",
    }[kind]


def runtime(kind, env):
    tools = {
        "uv": ("python", "uv"),
        "mypy": ("python", "uv"),
        "gradle": ("java",),
    }.get(kind, ("node", "npm"))
    return [
        platform.system(),
        platform.machine(),
        *platform.libc_ver(),
        *[
            subprocess.check_output(  # noqa: S603 - fixed tool names and version flag
                [tool, "--version"], env=env, text=True, stderr=subprocess.DEVNULL, timeout=5
            ).strip()
            for tool in tools
        ],
    ]


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate package key")
    return obj


def dependency_inputs(kind, files):
    lock_name, manifest_name = INPUTS[kind]
    try:
        if kind == "web":
            docs = {
                name: json.loads(data, object_pairs_hook=unique_object)
                for name, data in files.items()
            }
            lock = docs[lock_name]
            project = docs[manifest_name]
            roots = [project, lock, lock["packages"][""]]
        else:
            docs = {name: tomllib.loads(data.decode()) for name, data in files.items()}
            project = docs[manifest_name]["project"]
            # A registry dependency can share the project's name.
            (root,) = (
                package
                for package in docs[lock_name]["package"]
                if package["source"] in ({"virtual": "."}, {"editable": "."})
            )
            roots = [project, root]
        project_name, version = project["name"], project["version"]
        if not all(isinstance(field, str) and field.strip() for field in (project_name, version)):
            raise ValueError("invalid project identity")
        for root in roots:
            if root["name"] != project_name or root.pop("version") != version:
                raise ValueError("manifest and lockfile disagree")
        return {
            name: json.dumps(doc, separators=(",", ":"), allow_nan=False).encode()
            for name, doc in docs.items()
        }
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("invalid dependency cache input") from error


def cache_inputs(kind, repo):
    for name in INPUTS[kind]:
        path = repo / name
        if path.resolve() != path or not path.is_file() or path.stat().st_size > 32 * 1024**2:
            raise ValueError("invalid cache input")
        yield name, path.read_bytes()


def object_name(kind, repo, versions):
    # Build caches can embed the release. Only normalize downloaded dependencies.
    files = cache_inputs(kind, repo)
    if kind in {"web", "uv"}:
        files = dependency_inputs(kind, dict(files)).items()
    inputs = [(name, hashlib.sha256(data).hexdigest()) for name, data in files]
    payload = json.dumps([kind, versions, inputs], separators=(",", ":")).encode()
    return f"v1/{kind}/{hashlib.sha256(payload).hexdigest()}.zip"


def allowed(kind, path):
    top = path.parts[0]
    if kind == "uv":
        return top.startswith(("archive-v", "wheels-v")) and (
            top.startswith("archive-v") or path.parts[1:2] == ("pypi",)
        )
    if kind == "mypy":
        return (
            bool(re.fullmatch(r"\d+\.\d+", top)) and not path.name.endswith(".lock")
        ) or top in {"CACHEDIR.TAG", ".gitignore"}
    if kind == "next":
        return top in {"webpack", "swc", "turbopack", ".tsbuildinfo"}
    if kind == "gradle":
        return top.startswith(("files-", "metadata-")) and not path.name.endswith(".lock")
    return top.startswith(("content-v", "index-v"))


def pack(kind, source, target):
    total = 0
    if source.resolve() != source:
        raise ValueError("redirected seed path")
    with zipfile.ZipFile(target, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
        # uv indexes each unpacked PyPI wheel by an absolute directory symlink.
        # Store IDs only. Never follow arbitrary seed links or extract ZIP links.
        archives = set()
        if kind == "uv":
            for link in source.glob("wheels-v*/pypi/*/*"):
                if not link.is_symlink():
                    continue
                target_dir = link.resolve()
                ref = target_dir.relative_to(source).as_posix()
                if not re.fullmatch(r"archive-v[0-9]+/[a-zA-Z0-9_-]+", ref):
                    raise ValueError("invalid wheel reference")
                archives.add(ref)
                info = zipfile.ZipInfo(link.relative_to(source).as_posix() + ".wheel-ref")
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                archive.writestr(info, ref)
        for root, _, files in os.walk(source):
            for name in files:
                path = Path(root) / name
                rel = path.relative_to(source)
                if not allowed(kind, rel) or not stat.S_ISREG(path.lstat().st_mode):
                    continue
                if kind == "uv" and rel.parts[0].startswith("archive-v"):
                    if "/".join(rel.parts[:2]) not in archives:
                        continue
                total += path.stat().st_size
                if total > MAX_EXPANDED or len(archive.filelist) >= MAX_FILES:
                    raise ValueError("cache exceeds limits")
                archive.write(path, rel)
        if not archive.filelist:
            raise ValueError("empty cache")
    if target.stat().st_size > MAX_BYTES:
        raise ValueError("archive too large")


def unpack(kind, source, destination):
    # Publish by rename only after all CRCs, paths and sizes have been checked.
    if destination.resolve() != destination or destination.exists() or destination.is_symlink():
        raise ValueError("cache destination occupied or redirected")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as stage, zipfile.ZipFile(source) as z:
        if not 0 < len(z.filelist) <= MAX_FILES:
            raise ValueError("invalid file count")
        total = 0
        for info in z.infolist():
            rel = Path(info.filename)
            total += info.file_size
            if (
                not rel.parts
                or rel.is_absolute()
                or ".." in rel.parts
                or "\\" in info.filename
                or info.orig_filename != rel.as_posix()
                or not stat.S_ISREG(info.external_attr >> 16)
                or not allowed(kind, rel)
                or total > MAX_EXPANDED
            ):
                raise ValueError("unsafe cache entry")
            path = Path(stage) / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, path.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            if info.external_attr >> 16 & 0o111:
                path.chmod(0o755)
        if kind == "uv":
            for marker in Path(stage).glob("wheels-v*/pypi/*/*.wheel-ref"):
                if marker.stat().st_size > 128:
                    raise ValueError("invalid wheel reference")
                ref = marker.read_text()
                if (
                    not re.fullmatch(r"archive-v[0-9]+/[a-zA-Z0-9_-]+", ref)
                    or not (Path(stage) / ref).is_dir()
                ):
                    raise ValueError("missing wheel archive")
                marker.with_suffix("").symlink_to(destination / ref)
                marker.unlink()
        Path(stage).rename(destination)


def transfer(bucket, name, path, *, create=False):
    # The lane image has no gcloud. Never pass bearer tokens to subprocesses or follow redirects.
    metadata = http.client.HTTPConnection("metadata.google.internal", timeout=3)
    try:
        metadata.request(
            "GET",
            "/computeMetadata/v1/instance/service-accounts/default/token",
            headers={"Metadata-Flavor": "Google"},
        )
        token = json.loads(metadata.getresponse().read(16384))["access_token"]
    finally:
        metadata.close()
    headers = {"Authorization": f"Bearer {token}"}
    conn = http.client.HTTPSConnection("storage.googleapis.com", timeout=15)
    try:
        obj = urllib.parse.quote(name, safe="")
        if create:
            url = f"/upload/storage/v1/b/{bucket}/o?uploadType=media&ifGenerationMatch=0&name={obj}"
            headers.update(
                {"Content-Type": "application/zip", "Content-Length": str(path.stat().st_size)}
            )
            with path.open("rb") as data:
                conn.request("POST", url, body=data, headers=headers)
            return conn.getresponse().status in {200, 201, 412}
        conn.request("GET", f"/storage/v1/b/{bucket}/o/{obj}?alt=media", headers=headers)
        response = conn.getresponse()
        if response.status != 200 or not response.length or response.length > MAX_BYTES:
            return False
        length = response.length
        deadline = time.monotonic() + 45
        with path.open("xb") as dst:
            while time.monotonic() < deadline and (block := response.read(1024**2)):
                dst.write(block)
            return dst.tell() == length
    finally:
        conn.close()


def bucket_for(policy):
    bucket = policy.get("dependency_cache_bucket")
    if (
        policy.get("project") == "hussh-ci-compute"
        and policy.get("region") == "us-central1"
        and isinstance(bucket, str)
        and re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket)
        and bucket != policy.get("logs_bucket")
    ):
        return bucket
    return ""


class Cache:
    def __init__(self, policy, repo, home):
        self.bucket = bucket_for(policy)
        self.repo, self.home = repo, home
        self.stats = {"enabled": bool(self.bucket), "hits": 0, "misses": 0, "seconds": 0.0}
        self.attempted = set()

    def restore(self, kind, env):
        if not self.bucket or kind not in INPUTS or kind in self.attempted:
            return False
        self.attempted.add(kind)
        start = time.monotonic()
        hit = False
        try:
            key = object_name(kind, self.repo, runtime(kind, env))
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "cache.zip"
                if transfer(self.bucket, key, path):
                    dest = location(kind, self.repo, self.home)
                    if kind == "uv":
                        dest = self.home / ".cache/lane-uv"
                    unpack(kind, path, dest)
                    hit = True
        except Exception as error:
            # The cache must never change the outcome of a required install.
            print(f"Cache {kind} unavailable ({type(error).__name__})", flush=True)
        self.stats["hits" if hit else "misses"] += 1
        self.stats["seconds"] = round(self.stats["seconds"] + time.monotonic() - start, 3)
        return hit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["seed"])
    parser.add_argument("--trusted-base", required=True)
    parser.add_argument("--bucket", default="", help="Optional validated GCS cache bucket override")
    parser.add_argument("kind", choices=INPUTS)
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[2]
    policy = json.loads((repo / "config/ci-governance.json").read_text())["ci_compute_backend"]
    if args.bucket:
        policy = dict(policy, dependency_cache_bucket=args.bucket)
    bucket = bucket_for(policy)
    if os.getenv("GITHUB_EVENT_NAME") in {
        "pull_request",
        "merge_group",
        "pull_request_target",
    }:
        print("Refusing cache seed from untrusted GitHub event.", file=sys.stderr)
        return 1
    if not bucket:
        print(
            "Cache seed requires a valid dependency_cache_bucket in config/ci-governance.json "
            "(or a valid --bucket override distinct from logs_bucket).",
            file=sys.stderr,
        )
        return 1
    # The pinned SHA comes from the protected seed job. IAM, not event strings,
    # prevents the mirror worker from publishing objects.
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    if (
        args.trusted_base != head
        or subprocess.run(  # noqa: S603 - fixed git flags and allowlisted paths
            [
                "git",
                "diff",
                "--quiet",
                "HEAD",
                "--",
                *INPUTS[args.kind],
                "config/ci-governance.json",
            ],
            cwd=repo,
        ).returncode
    ):
        print(
            "Refusing cache seed: HEAD does not match --trusted-base or cache inputs are dirty.",
            file=sys.stderr,
        )
        return 1
    key = object_name(args.kind, repo, runtime(args.kind, os.environ))
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "cache.zip"
        pack(args.kind, location(args.kind, repo, Path.home()), path)
        return int(not transfer(bucket, key, path, create=True))


if __name__ == "__main__":
    raise SystemExit(main())
