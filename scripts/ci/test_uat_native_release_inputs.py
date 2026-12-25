# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

"""Exercise the protected verifier against committed trees, without signing."""

import json
import runpy
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().with_name("verify-uat-native-release-inputs.py")
NATIVE = runpy.run_path(str(SCRIPT))
APP = "hushh-webapp/ios/App"
PLIST = f"{APP}/App/Info.plist"
EXTENSION = f"{APP}/ChatNotificationService"
INPUTS = (
    f"{APP}/App/App.entitlements",
    f"{APP}/App/AppRelease.entitlements",
    f"{EXTENSION}/ChatNotificationService.entitlements",
    PLIST,
    f"{EXTENSION}/Info.plist",
    f"{APP}/App/PrivacyInfo.xcprivacy",
    f"{APP}/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme",
    "hushh-webapp/ios/release.xcconfig",
    "hushh-webapp/.env.local.d/ios/release-signing.xcconfig",
    "external/Custom-Info.plist",
    "external/Indirect.XCCONFIG",
)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def commit():
    git("add", "-f", ".")
    git("commit", "-qm", "signing fixture")
    return git("rev-parse", "HEAD")


def write(path, text):
    file = Path(path)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text)


@pytest.fixture
def main(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    git("config", "user.name", "CI")
    git("config", "user.email", "ci@example.com")
    git("config", "core.filemode", "true")
    git("config", "core.ignorecase", "false")
    write("hushh-webapp/package.json", "{}")
    for path in INPUTS:
        write(path, "original")
    write(
        "hushh-webapp/ios/release.xcconfig",
        '#include? "../.env.local.d/ios/release-signing.xcconfig"',
    )
    return commit()


def approval(authority, candidate):
    return NATIVE["review_record"](
        NATIVE["build_file_changes"](authority, candidate),
        NATIVE["build_manifest"](authority),
        NATIVE["build_manifest"](candidate),
    )


@pytest.mark.parametrize("path", INPUTS)
def test_changes_without_project_edits_require_review(main, path):
    write(path, "changed")
    with pytest.raises(ValueError, match="lack a matching Main review"):
        NATIVE["verify"](main, commit(), "uat")


@pytest.mark.parametrize("action", ["rename", "delete", "chmod", "add"])
def test_file_identity_is_part_of_review(main, action):
    file = Path(PLIST)
    if action == "rename":
        file.rename("renamed.plist")
    elif action == "delete":
        file.unlink()
    elif action == "chmod":
        file.chmod(0o755)
    else:
        write("root.XCPRIVACY", "new")
    with pytest.raises(ValueError, match="lack a matching Main review"):
        NATIVE["verify"](main, commit(), "uat")


@pytest.mark.parametrize(
    "action", ["alias", "symlink", "missing_blob", "missing_dependency"]
)
def test_even_identical_trees_require_resolvable_regular_inputs(main, action):
    if action == "alias":
        git(
            "update-index",
            "--add",
            "--cacheinfo",
            f"100644,{git('rev-parse', f'HEAD:{PLIST}')},{PLIST.upper()}",
        )
        git("commit", "-qm", "case alias")
    elif action == "symlink":
        Path("other.plist").symlink_to(PLIST)
        commit()
    elif action == "missing_blob":
        blob = git("rev-parse", f"HEAD:{PLIST}")
        Path(".git/objects", blob[:2], blob[2:]).unlink()
    else:
        write(NATIVE["PROJECT"], "missing release build dependencies")
        commit()
    revision = git("rev-parse", "HEAD")
    with pytest.raises(ValueError, match="Non-regular|Missing"):
        NATIVE["verify"](revision, revision, "uat")


def test_only_main_can_approve_exact_changes(main):
    verify = NATIVE["verify"]
    verify(main, main, "uat-isolated")
    write("hushh-webapp/package-lock.json", "{}")
    candidate = commit()
    record = approval(main, candidate)
    write(NATIVE["APPROVAL_PATH"], json.dumps(record))
    with pytest.raises(ValueError, match="lack a matching Main review"):
        verify(main, commit(), "uat")
    git("checkout", "-q", "--detach", main)
    write(NATIVE["APPROVAL_PATH"], json.dumps(record))
    reviewed = commit()
    verify(reviewed, candidate, "uat")
    with pytest.raises(ValueError, match="lack a matching Main review"):
        verify(reviewed, candidate, "uat-isolated")
    git("checkout", "-q", "--detach", candidate)
    write(PLIST, "unauthorized")
    with pytest.raises(ValueError, match="lack a matching Main review"):
        verify(reviewed, commit(), "uat")


def test_existing_26_12_8_main_approval(monkeypatch):
    monkeypatch.chdir(SCRIPT.parents[2])
    monkeypatch.setenv("GIT_NO_LAZY_FETCH", "1")
    authority = "e592c3ebecd09f89506579b7d7599fde5da89ec3"
    candidate = "b387a4f1c4c015035b3b77131268008f1a653c78"
    for sha in (authority, candidate):
        if subprocess.run(["git", "cat-file", "-e", sha], check=False).returncode:
            pytest.skip("26.12.8 history unavailable in this checkout")
    assert (
        json.loads(git("show", f"{candidate}:config/release-version.json"))["version"]
        == "26.12.8"
    )
    output = subprocess.check_output(
        [
            sys.executable,
            str(SCRIPT),
            "--main-sha",
            authority,
            "--application-sha",
            candidate,
            "--source-branch",
            "uat",
        ],
        text=True,
    )
    assert "Main-reviewed UAT release record" in output
