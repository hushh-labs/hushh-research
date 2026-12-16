"""Stage a classified security patch and publish only verified lockfile changes."""

import base64
import json
import os
import re
import subprocess
import tempfile
import tomllib
from pathlib import Path

from check_dependency_advisories import _manifest_index, _python_name, parse_semver

NPM = "hushh-webapp"
PIP = "consent-protocol"
EXPORTS = ("requirements.txt", "requirements-dev.txt")
EXPORT_SCRIPT = "scripts/sync_runtime_requirements.sh"


def _run(stage, *args):
    # No user config, auth variables, shell initialization or inherited install options.
    env = {"PATH": os.environ["PATH"], "HOME": str(stage), "UV_NO_BUILD": "1",
           "UV_PYTHON_DOWNLOADS": "never", "npm_config_ignore_scripts": "true"}
    result = subprocess.run(args, cwd=stage, env=env, timeout=120, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise ValueError(f"{args[0]} lock resolution or smoke failed")


def _plan(records, folder, original):
    plans = {}
    lock = "package-lock.json" if folder == NPM else "uv.lock"
    pins = _manifest_index(lock, original[lock])
    for record in records:
        name = record["package"]
        old, new = record["current_version_on_target"], record["first_patched_version"]
        fixes = record["first_patched_versions"]
        if (record.get("reason") or record.get("claimed_by_pr") or not fixes
                or not record["alert_numbers"] or any(type(n) is not int or n <= 0 for n in record["alert_numbers"])
                or not isinstance(fixes, list)
                or not all(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", v or "") for v in [old, new, *fixes])
                or any(parse_semver(v) is None for v in record["resolved_versions"])
                or any(parse_semver(v)[0] != parse_semver(old)[0] for v in fixes)
                or max(fixes, key=parse_semver) != new or parse_semver(old) >= parse_semver(new)):
            raise ValueError("unverified, major or non-forward security patch")
        path = record["manifest_path"]
        file = Path(path).name
        if file not in original or path != f"{folder}/{file}":
            raise ValueError("unsupported advisory manifest")
        if folder == PIP:
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
                raise ValueError("invalid Python package name")
            name = _python_name(name)
        observed = _manifest_index(file, original[file]) if file in EXPORTS else pins
        if (sorted(observed.get(name, ())) != record["resolved_versions"]
                or old not in pins.get(name, ()) or old not in observed.get(name, ())
                or (folder == PIP and pins[name] != {old})
                or plans.setdefault(name, (old, new)) != (old, new)):
            raise ValueError("stale or conflicting resolved versions")
    return plans


def _npm(stage, original, plans):
    manifest = json.loads(original["package.json"])
    expected = json.loads(original["package-lock.json"])
    root = expected["packages"][""]
    temporary = {}
    for name, (old, new) in plans.items():
        # Preserve unrelated versions (e.g. minimatch 3 under ESLint).
        changed = False
        for section in ("dependencies", "devDependencies", "optionalDependencies"):
            if manifest.get(section, {}).get(name) == old:
                manifest[section][name] = root[section][name] = new
                changed = True
        overrides = [(None, manifest.get("overrides", {}))]
        while overrides:
            owner, table = overrides.pop()
            for key, value in table.items():
                if isinstance(value, dict):
                    overrides.append((key, value))
                elif (owner if key == "." else key) == name and value in (old, "^" + old):
                    if value.startswith("^0.") and (old.startswith("0.0.") or
                                                    old.rsplit(".", 1)[0] != new.rsplit(".", 1)[0]):
                        raise ValueError("incompatible zero-major override")
                    table[key] = value.removesuffix(old) + new
                    changed = True
        if not changed:
            if any(name in manifest.get(section, {}) for section in (
                "dependencies", "devDependencies", "peerDependencies", "optionalDependencies"
            )) or name in manifest.get("overrides", {}):
                raise ValueError("unsupported direct npm constraint")
            temporary[f"{name}@{old}"] = new
    def render():
        return json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"

    text = original["package.json"] if manifest == json.loads(original["package.json"]) else render()
    # Force only the vulnerable transitive copy to resolve. No overrides are
    # added to the published manifest. npm ci verifies the real constraints.
    if temporary:
        overrides = manifest.setdefault("overrides", {})
        if temporary.keys() & overrides.keys():
            raise ValueError("conflicting scoped override")
        overrides.update(temporary)
        seed = json.loads(original["package-lock.json"])
        for path, entry in list(seed["packages"].items()):
            name = path.rsplit("node_modules/", 1)[-1]
            if f"{name}@{entry.get('version')}" in temporary:
                del seed["packages"][path]
        (stage / "package-lock.json").write_text(json.dumps(seed))
    proposed = render() if temporary else text
    (stage / "package.json").write_text(proposed)
    flags = ("--ignore-scripts", "--no-audit", "--no-fund", "--engine-strict")
    _run(stage, "npm", "install", "--package-lock-only", *flags)
    if (stage / "package.json").read_text() != proposed:
        raise ValueError("resolver changed the npm manifest")
    (stage / "package.json").write_text(text)
    _run(stage, "npm", "ci", "--dry-run", "--offline", *flags)
    actual = json.loads((stage / "package-lock.json").read_text())
    for path, entry in expected["packages"].items():
        name = path.rsplit("node_modules/", 1)[-1]
        if name not in plans or entry["version"] != plans[name][0]:
            continue
        new = plans[name][1]
        result = actual["packages"][path]
        url = f"https://registry.npmjs.org/{name}/-/{name.split('/')[-1]}-{new}.tgz"
        algorithm, _, digest = result["integrity"].partition("-")
        if (algorithm != "sha512" or len(base64.b64decode(digest, validate=True)) != 64
                or result["integrity"] == entry["integrity"]):
            raise ValueError("missing new npm integrity")
        entry.update(version=new, resolved=url, integrity=result["integrity"])
    if actual != expected or (stage / "package.json").read_text() != text:
        raise ValueError("unexpected npm graph or manifest change")
    return ("package-lock.json", "package.json")


def _check_distributions(entry, result):
    """Only accept fresh PyPI artifact metadata for the requested release."""
    wheels = result.get("wheels")
    if not isinstance(wheels, list) or not wheels or ("sdist" in entry and "sdist" not in result):
        raise ValueError("missing release artifacts")
    old_hashes = {a.get("hash") for a in [*entry.get("wheels", []), entry.get("sdist", {})]}
    base = r"https://files\.pythonhosted\.org/packages/[a-f0-9]{2}/[a-f0-9]{2}/[a-f0-9]{60}/"
    release = re.escape(_python_name(entry["name"]).replace("-", "_") + "-" + entry["version"])
    wheel = r"-(?:[0-9][\w.]*-)?[\w.]+-[\w.]+-[\w.]+\.whl"
    artifacts = [(item, wheel) for item in wheels]
    if "sdist" in result:
        artifacts.append((result["sdist"], r"\.(?:tar\.gz|zip)"))
    for item, suffix in artifacts:
        if (not re.fullmatch(base + release + suffix, item["url"], re.ASCII)
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", item["hash"])
                or item["hash"] in old_hashes):
            raise ValueError("invalid or stale Python distribution")


def _pip(stage, original, plans, exporter):
    if exporter.resolve() != exporter or not exporter.is_file():
        raise ValueError("missing or symlinked Dev exporter")
    upgrades = [arg for name, (_, new) in plans.items() for arg in ("--upgrade-package", f"{name}=={new}")]
    _run(stage, "uv", "lock", "--no-build", *upgrades)
    _run(stage, "uv", "lock", "--check", "--no-build", "--offline")
    _run(stage, "bash", str(exporter))
    _run(stage, "bash", str(exporter), "--check")
    before = tomllib.loads(original["uv.lock"])
    after = tomllib.loads((stage / "uv.lock").read_text())
    for entry, result in zip(before["package"], after["package"], strict=True):
        name = _python_name(entry["name"])
        if name in plans:
            entry["version"] = plans[name][1]
            _check_distributions(entry, result)
            for field in ("sdist", "wheels"):
                entry.pop(field, None)
                result.pop(field, None)
    if before != after or (stage / "pyproject.toml").read_text() != original["pyproject.toml"]:
        raise ValueError("unexpected uv graph or manifest change")
    for file in EXPORTS:
        expected = original[file]
        for name, (old, new) in plans.items():
            expected = re.sub(rf"(?m)^{re.escape(name)}=={re.escape(old)}(?=[ ;]|$)", f"{name}=={new}", expected)
        exported = _manifest_index(file, expected)
        if any(old in exported.get(name, ()) for name, (old, _) in plans.items()):
            raise ValueError("unsupported runtime export pin")
        if (stage / file).read_text() != expected:
            raise ValueError("unexpected requirements export")
    return ("uv.lock", *EXPORTS)


def apply_patch(root: Path, records: list[dict]) -> list[str]:
    """Resolve one ecosystem in isolation. Caller supplies a clean disposable checkout."""
    try:
        ecosystems = {record["ecosystem"] for record in records}
        if ecosystems == {"npm"}:
            folder, inputs = NPM, ("package.json", "package-lock.json")
        elif ecosystems == {"pip"}:
            folder, inputs = PIP, ("pyproject.toml", "uv.lock", *EXPORTS)
        else:
            raise ValueError("expected one supported ecosystem")
        source = root.resolve() / folder
        if any((source / file).resolve() != source / file for file in inputs):
            raise ValueError("refusing symlinked patch inputs")
        original = {file: (source / file).read_text() for file in inputs}
        plans = _plan(records, folder, original)
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp)
            for file, text in original.items():
                (stage / file).write_text(text)
            if folder == PIP:
                outputs = _pip(stage, original, plans, source / EXPORT_SCRIPT)
            else:
                outputs = _npm(stage, original, plans)
            pins = _manifest_index(outputs[0], (stage / outputs[0]).read_text())
            for name, (old, new) in plans.items():
                if old in pins[name] or new not in pins[name]:
                    raise ValueError("requested patch did not resolve")
            changes = {file: content for file in outputs
                       if (content := (stage / file).read_text()) != original[file]}
            for file, text in changes.items():
                (source / file).write_text(text)
            return [f"{folder}/{file}" for file in changes]
    except (OSError, subprocess.TimeoutExpired, KeyError, TypeError, AttributeError) as exc:
        raise ValueError("invalid patch inputs or failed lockfile verification") from exc
