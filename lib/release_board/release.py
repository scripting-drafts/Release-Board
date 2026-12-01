"""Lifecycle operations: check, test, build source, upload, watch."""

from __future__ import annotations

import os
import re
import shutil
import tempfile
import time
from datetime import datetime
from email.utils import format_datetime
from pathlib import Path
from typing import Any

from .bootstrap import ensure_first_release
from .config import load_config, profile_for, root_entry
from .gitinfo import inspect_root
from .launchpad import observe, status_for
from .packaging import inspect_package
from . import __version__
from .slsa import create_attestation, verify_attestation
from .state import prune_uploaded_build
from .trace import read_ledger, record_build, record_published, record_upload
from .util import (
    APP_ROOT,
    ensure_dir,
    git_out,
    now_iso,
    parse_dpkg_changelog,
    run,
    series_version,
    sha256_file,
    split_version,
    state_dir,
    write_json_atomic,
    write_text_atomic,
)


def _series_list(profile: dict[str, Any], selected: list[str] | None = None) -> list[str]:
    if selected:
        result = []
        for item in selected:
            result.extend(part for part in re.split(r"[,\s]+", item) if part)
        return result
    untested = set(profile.get("untested", []))
    return [series for series in profile.get("series", []) if series not in untested]


def _ledger_entries(config: dict[str, Any]) -> list[dict[str, Any]]:
    return read_ledger(config)


def _published_matches(published: str, base: str, series: str, jammy_native: bool) -> bool:
    if not published:
        return False
    if jammy_native and series == "jammy":
        return published == base
    return published.startswith(f"{base}-0ubuntu") and published.endswith(f"~{series}1")


def _published_base(published: str, series: str, jammy_native: bool) -> str:
    if not published:
        return ""
    if jammy_native and series == "jammy":
        return published
    match = re.match(r"^(.*)-0ubuntu\d+~" + re.escape(series) + r"1$", published)
    return match.group(1) if match else published


def _published_revision(published: str) -> int:
    match = re.search(r"-0ubuntu(\d+)~", published or "")
    return int(match.group(1)) if match else 1


def _next_revision(published: str, base: str, series: str, jammy_native: bool) -> int:
    published_base = _published_base(published, series, jammy_native)
    if published_base != base:
        return 1
    return _published_revision(published) + 1


def _dpkg_compare(left: str, right: str) -> int | None:
    if not left or not right:
        return None
    if run(["dpkg", "--compare-versions", left, "eq", right], timeout=10).returncode == 0:
        return 0
    if run(["dpkg", "--compare-versions", left, "lt", right], timeout=10).returncode == 0:
        return -1
    return 1


def check_release(
    root: Path,
    config: dict[str, Any] | None = None,
    require_tag: bool = False,
    require_sync: bool = False,
) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    git = inspect_root(root)
    package = inspect_package(root, config)
    blockers: list[str] = []
    notes: list[str] = []

    if not git.get("isGit"):
        blockers.append("not a Git repository")
    else:
        if git.get("statusError"):
            blockers.append(f"cannot read git status: {git['statusError']}")
        elif git.get("dirty"):
            blockers.append(f"working tree is dirty ({git['dirty']} file(s))")
        if git.get("branch") != "main":
            blockers.append(f"release from main, not {git.get('branch') or 'detached HEAD'}")
        if git.get("ahead") or git.get("behind"):
            message = (
                f"branch is not in sync with {git.get('upstream') or 'upstream'} "
                f"(behind {git.get('behind')}, ahead {git.get('ahead')})"
            )
            if require_sync:
                blockers.append(message)
            else:
                notes.append(f"{message}; the pipeline push step will publish it")

    if package.get("errors"):
        blockers.extend(package["errors"])
    if package.get("warnings"):
        notes.extend(
            warning
            for warning in package["warnings"]
            if not warning.startswith("release tag") and not warning.startswith("signing key")
        )
    if not package.get("dput", {}).get("configured"):
        blockers.append(f"dput target {package.get('ppa', '?')} is not configured")
    if not package.get("signingKey", {}).get("present"):
        blockers.append(f"signing key: {package.get('signingKey', {}).get('message', 'not available')}")
    tag_name = f"v{package.get('baseVersion', '?')}"
    tag = package.get("tag", {})
    if not tag.get("present"):
        if require_tag:
            blockers.append(f"release tag {tag_name} is missing")
        else:
            notes.append(f"release tag {tag_name} will be created by the build")
    elif not tag.get("signed"):
        blockers.append(f"release tag {tag_name} is not signed")
    elif not tag.get("pointsAtHead"):
        blockers.append(f"release tag {tag_name} does not point at HEAD")
    elif git.get("isGit"):
        remote = root_entry(root, config).get("remote", "origin")
        remote_tag = run(["git", "ls-remote", "--tags", remote, f"refs/tags/{tag_name}"], cwd=root, timeout=30)
        pushed = remote_tag.returncode == 0 and bool(remote_tag.stdout.strip())
        if not pushed:
            if require_tag:
                blockers.append(f"release tag {tag_name} is not pushed to origin")
            else:
                notes.append(f"release tag {tag_name} exists locally; push it before upload")

    profile = profile_for(package.get("source", root.name), config)
    untested = profile.get("untested", [])
    if untested:
        notes.append(f"untested preview series skipped: {', '.join(untested)}")
    parsed = split_version(package.get("version", ""))
    launchpad_rows = []
    try:
        data = observe(config=config)
    except Exception as exc:
        data = {"archives": {}, "error": str(exc)}
        notes.append(f"Launchpad unavailable: {exc}")
    for series in _series_list(profile):
        jammy_native = bool(profile.get("jammyNative"))
        published = status_for(data, str(profile.get("ppa")), package.get("source", ""), series, "").get(
            "publishedVersion", ""
        )
        published_base = _published_base(published, series, jammy_native)
        comparison = _dpkg_compare(published_base, parsed["base"])
        revision = parsed["revision"]
        if comparison == 0:
            revision = _next_revision(published, parsed["base"], series, jammy_native)
        expected = series_version(parsed["base"], series, revision, jammy_native)
        status = status_for(data, str(profile.get("ppa")), package.get("source", ""), series, expected)
        status["expectedVersion"] = expected
        status["publishedBase"] = published_base
        status["comparison"] = comparison
        if comparison is not None and comparison > 0:
            blockers.append(
                f"{series}: published {published} is newer than local base {parsed['base']}"
            )
        elif comparison == 0:
            status["state"] = "published"
            if jammy_native and series == "jammy":
                notes.append(f"{series}: already published {published}; bump the base version to release again")
            else:
                notes.append(f"{series}: already published {published}; next local revision is {revision}")
        elif status.get("state") == "failed" and status.get("latestVersion", "").startswith(parsed["base"]):
            blockers.append(f"{series}: Launchpad build failed for {status.get('latestVersion')}")
        launchpad_rows.append(status)

    payload = {
        "ok": not blockers,
        "root": str(root),
        "package": package,
        "git": git,
        "launchpad": launchpad_rows,
        "blockers": blockers,
        "notes": notes,
        "checkedAt": now_iso(),
    }
    if blockers:
        payload["error"] = "; ".join(blockers)
    return payload


def _next_base_version(base: str) -> str:
    match = re.match(r"^(.*?)(\d+)$", base)
    if not match:
        raise ValueError(f"cannot bump base version {base!r}")
    return f"{match.group(1)}{int(match.group(2)) + 1}"


def _release_records(config: dict[str, Any], source: str, base: str) -> list[dict[str, Any]]:
    records = []
    for event in read_ledger(config):
        if event.get("package") != source:
            continue
        if event.get("event") not in {"built", "uploaded", "published"}:
            continue
        provenance = event.get("provenance")
        event_base = event.get("baseVersion") or (
            provenance.get("baseVersion") if isinstance(provenance, dict) else ""
        )
        if event_base == base:
            records.append(event)
    return records


def _published_rows(
    config: dict[str, Any],
    package: dict[str, Any],
    profile: dict[str, Any],
) -> tuple[list[dict[str, Any]], str]:
    try:
        data = observe(config=config)
    except Exception as exc:
        return [], str(exc)
    rows = []
    for series in _series_list(profile):
        status = status_for(
            data,
            str(profile.get("ppa")),
            str(package.get("source", "")),
            series,
            "",
        )
        published = status.get("publishedVersion", "")
        rows.append(
            {
                "series": series,
                "publishedVersion": published,
                "publishedBase": _published_base(
                    published, series, bool(profile.get("jammyNative"))
                ),
            }
        )
    return rows, ""


def _consumed_release(
    config: dict[str, Any],
    package: dict[str, Any],
    profile: dict[str, Any],
    base: str,
) -> dict[str, Any]:
    records = _release_records(config, str(package.get("source", "")), base)
    published, launchpad_error = _published_rows(config, package, profile)
    consumed = bool(records)
    for row in published:
        comparison = _dpkg_compare(row.get("publishedBase", ""), base)
        if comparison is not None and comparison >= 0:
            consumed = True
            break
    reasons = []
    if records:
        events = sorted({str(item.get("event", "")) for item in records})
        reasons.append("ledger records: " + ", ".join(events))
    published_bases = sorted(
        {row["publishedBase"] for row in published if row.get("publishedBase")}
    )
    if published_bases:
        reasons.append("published: " + ", ".join(published_bases))
    return {
        "consumed": consumed,
        "records": records,
        "published": published,
        "publishedBases": published_bases,
        "launchpadError": launchpad_error,
        "reasons": reasons,
    }


def _changelog_entry(
    package: dict[str, Any],
    new_base: str,
    subjects: list[str],
) -> str:
    source = package.get("source", "")
    distribution = package.get("distribution") or "jammy"
    urgency = package.get("urgency") or "medium"
    control = package.get("control") or {}
    maintainer = control.get("maintainer") or package.get("maintainer", "")
    if not source or not maintainer:
        raise ValueError(
            "debian/control and debian/changelog are missing Source or Maintainer")
    stamp = format_datetime(datetime.now().astimezone())
    lines = [f"{source} ({new_base}) {distribution}; urgency={urgency}", ""]
    if subjects:
        lines.append("  * Changes since the previous release:")
        for subject in subjects[:20]:
            lines.append(f"    - {subject}")
        if len(subjects) > 20:
            lines.append(f"    - ... and {len(subjects) - 20} more")
    else:
        lines.append(f"  * Release {new_base}.")
    lines.extend(["", f" -- {maintainer}  {stamp}"])
    return "\n".join(lines).rstrip() + "\n\n"


def _bump_release(
    root: Path,
    config: dict[str, Any],
    package: dict[str, Any],
    stale_tag: str,
    commit: bool,
    dry_run: bool,
    published_bases: list[str] | None = None,
) -> dict[str, Any]:
    base = package.get("baseVersion", "")
    if not base:
        return {"ok": False, "error": "debian/changelog has no base version"}
    try:
        new_base = _next_base_version(base)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    for published in published_bases or []:
        while True:
            comparison = _dpkg_compare(new_base, published)
            if comparison is None or comparison > 0:
                break
            try:
                new_base = _next_base_version(new_base)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}

    remote = root_entry(root, config).get("remote", "origin")
    remote_exists = (
        run(["git", "remote", "get-url", remote], cwd=root, timeout=10).returncode == 0
    )
    while True:
        tag = f"v{new_base}"
        existing = git_out(["rev-parse", "-q", "--verify", f"refs/tags/{tag}"], root)
        if not existing:
            if not remote_exists:
                break
            remote_tag = run(
                ["git", "ls-remote", "--tags", remote, f"refs/tags/{tag}"],
                cwd=root,
                timeout=30,
            )
            if remote_tag.returncode != 0:
                return {
                    "ok": False,
                    "error": f"cannot inspect {remote} tags",
                    "output": (remote_tag.stderr or remote_tag.stdout).strip(),
                }
            if not remote_tag.stdout.strip():
                break
        try:
            new_base = _next_base_version(new_base)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}

    profile = profile_for(package.get("source", root.name), config)
    version_files = [str(item) for item in profile.get("versionFiles", [])]
    if not version_files:
        return {"ok": False, "error": "no version files configured for the package"}

    bump_dates = profile.get("bumpDates", {})
    today = datetime.now().astimezone().date().isoformat()
    changes: list[str] = []
    updates: dict[str, str] = {}
    for name in version_files:
        if name == "debian/changelog":
            continue
        path = root / name
        if not path.is_file():
            return {"ok": False, "error": f"version file not found: {name}"}
        text = path.read_text(encoding="utf-8", errors="replace")
        if path.suffix == ".json":
            updated = text.replace(f'"{base}"', f'"{new_base}"')
        else:
            updated = text.replace(base, new_base)
        if updated == text:
            return {"ok": False, "error": f"version file does not mention {base}: {name}"}
        date_key = bump_dates.get(name) if isinstance(bump_dates, dict) else ""
        if date_key:
            updated = re.sub(
                rf'("{re.escape(str(date_key))}"\s*:\s*")[^"]+(")',
                rf"\g<1>{today}\g<2>",
                updated,
            )
        updates[name] = updated
        changes.append(name)

    subjects = [
        line.strip()
        for line in git_out(
            ["log", "--format=%s", "--reverse", f"{stale_tag}..HEAD"], root
        ).splitlines()
        if line.strip()
    ]
    unique_subjects = list(dict.fromkeys(subjects))
    try:
        entry = _changelog_entry(package, new_base, unique_subjects)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    changelog = root / "debian" / "changelog"
    if not changelog.is_file():
        return {"ok": False, "error": "debian/changelog is missing"}
    updates["debian/changelog"] = entry + changelog.read_text(encoding="utf-8")
    changes.append("debian/changelog")

    if not dry_run:
        for name, text in updates.items():
            write_text_atomic(root / name, text)
        if commit:
            add = run(["git", "add", "--", *changes], cwd=root, timeout=60)
            if add.returncode != 0:
                return {
                    "ok": False,
                    "error": "cannot stage version bump",
                    "output": (add.stderr or add.stdout).strip(),
                }
            make_commit = run(
                ["git", "commit", "-s", "-m", f"Release {new_base}"],
                cwd=root,
                timeout=120,
            )
            if make_commit.returncode != 0:
                return {
                    "ok": False,
                    "error": "cannot commit version bump",
                    "output": (make_commit.stderr or make_commit.stdout).strip(),
                }

    return {
        "ok": True,
        "action": "bumped",
        "from": base,
        "to": new_base,
        "tag": f"v{new_base}",
        "changed": changes,
        "committed": bool(commit and not dry_run),
        "dryRun": dry_run,
        "changelog": entry,
    }


def repair_release(
    root: Path,
    config: dict[str, Any] | None = None,
    confirm: bool = False,
    bump: bool = False,
    commit: bool = False,
    move_tag: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Correct a stale release tag without rewriting a consumed release."""
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    if package.get("errors"):
        return {
            "ok": False,
            "error": "packaging preflight failed",
            "details": package["errors"],
        }
    tag = package.get("tag", {})
    tag_name = tag.get("name") or f"v{package.get('baseVersion', '')}"
    if not tag.get("present"):
        return {
            "ok": True,
            "action": "none",
            "message": f"{tag_name} is missing; the release build will create it",
        }
    if tag.get("pointsAtHead"):
        return {
            "ok": True,
            "action": "none",
            "message": f"{tag_name} already points at HEAD",
        }

    git = inspect_root(root)
    if not git.get("isGit"):
        return {"ok": False, "error": "not a Git repository"}
    if git.get("dirty"):
        return {
            "ok": False,
            "error": f"working tree is dirty ({git['dirty']} file(s)); commit before repairing",
        }
    if git.get("branch") != "main":
        return {
            "ok": False,
            "error": f"repair from main, not {git.get('branch') or 'detached HEAD'}",
        }

    base = package.get("baseVersion", "")
    profile = profile_for(package.get("source", root.name), config)
    consumed = _consumed_release(config, package, profile, base)

    if consumed["consumed"]:
        if not bump:
            return {
                "ok": False,
                "action": "bump-required",
                "error": (
                    f"{tag_name} is stale and release {base} is already consumed; "
                    "bump the base version instead of moving the tag"
                ),
                "reasons": consumed["reasons"],
                "records": len(consumed["records"]),
                "published": consumed["published"],
                "launchpadError": consumed["launchpadError"],
            }
        return _bump_release(
            root,
            config,
            package,
            tag_name,
            commit,
            dry_run,
            published_bases=consumed["publishedBases"],
        )

    remote = root_entry(root, config).get("remote", "origin")
    remote_exists = (
        run(["git", "remote", "get-url", remote], cwd=root, timeout=10).returncode == 0
    )
    pushed = False
    if remote_exists:
        remote_tag = run(
            ["git", "ls-remote", "--tags", remote, f"refs/tags/{tag_name}"],
            cwd=root,
            timeout=30,
        )
        if remote_tag.returncode != 0:
            return {
                "ok": False,
                "error": f"cannot inspect {remote} tags",
                "output": (remote_tag.stderr or remote_tag.stdout).strip(),
            }
        pushed = bool(remote_tag.stdout.strip())
    if pushed and not move_tag:
        return {
            "ok": False,
            "action": "move-required",
            "error": (
                f"{tag_name} is stale and exists on {remote}; "
                "rerun with --move-tag to replace the unused tag"
            ),
            "remote": remote,
        }
    if pushed and not confirm:
        return {
            "ok": False,
            "action": "confirm-required",
            "error": f"replacing {tag_name} on {remote} requires --confirm",
        }
    if dry_run:
        return {
            "ok": True,
            "action": "replaced",
            "tag": tag_name,
            "dryRun": True,
            "remote": pushed,
        }

    if pushed:
        delete_remote = run(
            ["git", "push", remote, f":refs/tags/{tag_name}"],
            cwd=root,
            timeout=120,
        )
        if delete_remote.returncode != 0:
            return {
                "ok": False,
                "error": f"cannot delete {tag_name} from {remote}",
                "output": (delete_remote.stderr or delete_remote.stdout).strip(),
            }
    delete_local = run(["git", "tag", "-d", tag_name], cwd=root, timeout=30)
    if delete_local.returncode != 0:
        return {
            "ok": False,
            "error": f"cannot delete local tag {tag_name}",
            "output": (delete_local.stderr or delete_local.stdout).strip(),
        }
    created = ensure_tag(root, base, config, message=f"Release {tag_name}")
    if not created.get("ok"):
        return {
            "ok": False,
            "error": f"cannot recreate {tag_name}",
            "tag": created,
        }
    return {
        "ok": True,
        "action": "replaced",
        "tag": tag_name,
        "remote": pushed,
        "previous": tag.get("commit", ""),
        "created": created.get("tag", ""),
    }


def run_tests(root: Path, config: dict[str, Any] | None = None) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    profile = profile_for(package.get("source", root.name), config)
    command = list(profile.get("test", []))
    if not command:
        return {"ok": True, "command": [], "output": "no test command configured", "returncode": 0}
    proc = run(command, cwd=root, timeout=1800)
    return {
        "ok": proc.returncode == 0,
        "command": command,
        "output": (proc.stdout + proc.stderr).strip(),
        "returncode": proc.returncode,
    }


def ensure_tag(root: Path, base: str, config: dict[str, Any], message: str = "") -> dict[str, Any]:
    root = root.expanduser().resolve()
    tag = f"v{base}"
    existing = git_out(["rev-parse", "-q", "--verify", f"refs/tags/{tag}"], root)
    if existing:
        verify = run(["git", "tag", "-v", tag], cwd=root, timeout=20)
        commit = git_out(["rev-parse", f"{tag}^{{commit}}"], root)
        head = git_out(["rev-parse", "HEAD"], root)
        return {
            "ok": verify.returncode == 0 and commit == head,
            "tag": tag,
            "created": False,
            "signed": verify.returncode == 0,
            "pointsAtHead": commit == head,
            "message": (verify.stderr or verify.stdout).strip()[:300],
        }
    key = str(config.get("signKey", ""))
    args = ["git", "tag", "-s", "-a", tag, "-m", message or f"Release {tag}"]
    if key:
        args.extend(["-u", key])
    proc = run(args, cwd=root, timeout=120)
    commit = git_out(["rev-parse", f"{tag}^{{commit}}"], root)
    head = git_out(["rev-parse", "HEAD"], root)
    return {
        "ok": proc.returncode == 0,
        "tag": tag,
        "created": proc.returncode == 0,
        "signed": proc.returncode == 0,
        "pointsAtHead": commit == head,
        "message": (proc.stderr or proc.stdout).strip()[:300],
    }


def _tag_state(status: dict[str, Any]) -> str:
    if not status.get("present"):
        return "missing"
    if not status.get("pointsAtHead"):
        return "stale"
    if not status.get("signed"):
        return "unsigned"
    if not status.get("remoteKnown"):
        return "unknown"
    if not status.get("pushed"):
        return "unpushed"
    return "current"


def _remote_tag(root: Path, remote: str, tag_name: str) -> dict[str, Any]:
    configured = (
        run(["git", "remote", "get-url", remote], cwd=root, timeout=10).returncode == 0
    )
    if not configured:
        return {
            "known": True,
            "configured": False,
            "pushed": False,
            "object": "",
            "commit": "",
            "error": "",
        }
    proc = run(
        ["git", "ls-remote", "--tags", remote, f"refs/tags/{tag_name}*"],
        cwd=root,
        timeout=30,
    )
    if proc.returncode != 0:
        return {
            "known": False,
            "configured": True,
            "pushed": False,
            "object": "",
            "commit": "",
            "error": (proc.stderr or proc.stdout).strip(),
        }
    tag_object = ""
    tag_commit = ""
    for line in proc.stdout.splitlines():
        parts = line.split("\t", 1)
        if len(parts) != 2:
            continue
        sha, ref = parts
        if ref == f"refs/tags/{tag_name}":
            tag_object = sha
        elif ref == f"refs/tags/{tag_name}^{{}}":
            tag_commit = sha
    return {
        "known": True,
        "configured": True,
        "pushed": bool(tag_object or tag_commit),
        "object": tag_object,
        "commit": tag_commit or tag_object,
        "error": "",
    }


def tag_status(root: Path, config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Inspect the release tag locally and on the configured remote."""
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    tag = package.get("tag", {})
    tag_name = tag.get("name") or f"v{package.get('baseVersion', '')}"
    result: dict[str, Any] = {
        "ok": False,
        "state": "unknown",
        "name": tag_name,
        "baseVersion": str(package.get("baseVersion", "")),
        "present": bool(tag.get("present")),
        "signed": bool(tag.get("signed")),
        "pointsAtHead": bool(tag.get("pointsAtHead")),
        "pushed": False,
        "remote": "",
        "remoteKnown": False,
        "remoteConfigured": False,
        "remoteCommit": "",
        "commit": str(tag.get("commit", "")),
        "head": "",
        "subject": "",
        "message": "",
    }
    git = inspect_root(root)
    head = git.get("head", {}) if isinstance(git.get("head"), dict) else {}
    result["head"] = str(head.get("sha", ""))
    result["subject"] = str(head.get("subject", ""))
    if package.get("errors"):
        result["message"] = "; ".join(str(item) for item in package["errors"])
        return result
    if not git.get("isGit"):
        result["message"] = "not a Git repository"
        return result

    entry = root_entry(root, config)
    remote = str(entry.get("remote") or "origin")
    result["remote"] = remote
    remote_state = _remote_tag(root, remote, tag_name)
    result["remoteKnown"] = bool(remote_state["known"])
    result["remoteConfigured"] = bool(remote_state["configured"])
    result["pushed"] = bool(remote_state["pushed"])
    result["remoteCommit"] = str(remote_state["commit"])
    result["ok"] = True
    if not remote_state["known"]:
        result["state"] = "unknown"
        result["message"] = f"cannot inspect {remote} tags: {remote_state['error']}"
        return result
    if not result["present"] and result["pushed"]:
        result["state"] = "unknown"
        result["message"] = f"{tag_name} exists on {remote} but not locally; fetch tags and retry"
        return result
    if not remote_state["configured"]:
        result["message"] = f"remote {remote} is not configured"
    result["state"] = _tag_state(result)
    return result


def create_tag(
    root: Path,
    config: dict[str, Any] | None = None,
    message: str = "",
) -> dict[str, Any]:
    """Create the signed release tag at HEAD without building."""
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    if package.get("errors"):
        return {
            "ok": False,
            "error": "packaging preflight failed",
            "details": package["errors"],
        }
    tag = package.get("tag", {})
    tag_name = tag.get("name") or f"v{package.get('baseVersion', '')}"
    if tag.get("present"):
        return {
            "ok": False,
            "action": "exists",
            "tag": tag_name,
            "error": f"{tag_name} already exists",
        }
    git = inspect_root(root)
    if not git.get("isGit"):
        return {"ok": False, "error": "not a Git repository"}
    if git.get("statusError"):
        return {"ok": False, "error": f"cannot read git status: {git['statusError']}"}
    if git.get("dirty"):
        return {
            "ok": False,
            "error": (
                f"working tree is dirty ({git['dirty']} file(s)); "
                "commit before creating a release tag"
            ),
        }
    if git.get("branch") != "main":
        return {
            "ok": False,
            "error": f"create tags from main, not {git.get('branch') or 'detached HEAD'}",
        }
    remote = str(root_entry(root, config).get("remote") or "origin")
    remote_state = _remote_tag(root, remote, tag_name)
    if not remote_state["known"]:
        return {
            "ok": False,
            "error": f"cannot inspect {remote} tags: {remote_state['error']}",
        }
    if remote_state["pushed"]:
        return {
            "ok": False,
            "action": "remote-only",
            "tag": tag_name,
            "remote": remote,
            "error": f"{tag_name} already exists on {remote}; fetch tags and retry",
        }
    created = ensure_tag(
        root,
        str(package.get("baseVersion", "")),
        config,
        message=message or f"Release {tag_name}",
    )
    if not created.get("ok"):
        return {
            "ok": False,
            "error": f"cannot create {tag_name}",
            "tag": created,
        }
    head = git.get("head", {}) if isinstance(git.get("head"), dict) else {}
    return {
        "ok": True,
        "action": "created",
        "tag": tag_name,
        "commit": str(head.get("sha", "")),
        "subject": str(head.get("subject", "")),
        "remote": remote,
        "created": created,
    }


def resign_tag(
    root: Path,
    config: dict[str, Any] | None = None,
    confirm: bool = False,
    move_remote: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Replace an unsigned tag with a signed tag without rewriting history."""
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    if package.get("errors"):
        return {
            "ok": False,
            "error": "packaging preflight failed",
            "details": package["errors"],
        }
    tag = package.get("tag", {})
    tag_name = tag.get("name") or f"v{package.get('baseVersion', '')}"
    if not tag.get("present"):
        return {
            "ok": False,
            "action": "missing",
            "error": f"{tag_name} is missing; create it instead",
        }
    if tag.get("signed"):
        return {
            "ok": False,
            "action": "none",
            "error": f"{tag_name} is already signed",
        }
    if not tag.get("pointsAtHead"):
        return {
            "ok": False,
            "action": "stale",
            "error": f"{tag_name} does not point at HEAD; repair it instead",
        }
    git = inspect_root(root)
    if not git.get("isGit"):
        return {"ok": False, "error": "not a Git repository"}
    if git.get("statusError"):
        return {"ok": False, "error": f"cannot read git status: {git['statusError']}"}
    if git.get("dirty"):
        return {
            "ok": False,
            "error": (
                f"working tree is dirty ({git['dirty']} file(s)); "
                "commit before re-signing the tag"
            ),
        }
    if git.get("branch") != "main":
        return {
            "ok": False,
            "error": f"re-sign tags from main, not {git.get('branch') or 'detached HEAD'}",
        }
    base = str(package.get("baseVersion", ""))
    profile = profile_for(package.get("source", root.name), config)
    consumed = _consumed_release(config, package, profile, base)
    if consumed["consumed"]:
        return {
            "ok": False,
            "action": "consumed",
            "error": (
                f"{tag_name} belongs to a consumed release; "
                "bump the version with Repair instead of re-signing"
            ),
            "reasons": consumed["reasons"],
            "records": len(consumed["records"]),
            "published": consumed["published"],
            "launchpadError": consumed["launchpadError"],
        }
    remote = str(root_entry(root, config).get("remote") or "origin")
    remote_state = _remote_tag(root, remote, tag_name)
    if not remote_state["known"]:
        return {
            "ok": False,
            "error": f"cannot inspect {remote} tags: {remote_state['error']}",
        }
    if remote_state["pushed"] and not move_remote:
        return {
            "ok": False,
            "action": "move-required",
            "error": (
                f"{tag_name} exists on {remote}; "
                "confirm replacing the remote tag before re-signing"
            ),
            "remote": remote,
        }
    if not confirm and not dry_run:
        return {
            "ok": False,
            "action": "confirm-required",
            "error": f"re-signing {tag_name} requires confirmation",
        }
    head = git.get("head", {}) if isinstance(git.get("head"), dict) else {}
    details = {
        "tag": tag_name,
        "previous": str(tag.get("commit", "")),
        "head": str(head.get("sha", "")),
        "subject": str(head.get("subject", "")),
        "remoteName": remote,
        "remote": bool(remote_state["pushed"]),
        "remoteCommit": str(remote_state["commit"]),
    }
    if dry_run:
        return {"ok": True, "action": "resigned", "dryRun": True, **details}

    previous_object = git_out(["rev-parse", f"refs/tags/{tag_name}"], root)
    delete_local = run(["git", "tag", "-d", tag_name], cwd=root, timeout=30)
    if delete_local.returncode != 0:
        return {
            "ok": False,
            "error": f"cannot delete local tag {tag_name}",
            "output": (delete_local.stderr or delete_local.stdout).strip(),
        }
    created = ensure_tag(root, base, config, message=f"Release {tag_name}")
    if not created.get("ok"):
        if previous_object:
            run(
                ["git", "update-ref", f"refs/tags/{tag_name}", previous_object],
                cwd=root,
                timeout=30,
            )
        return {
            "ok": False,
            "error": f"cannot recreate {tag_name}",
            "tag": created,
            **details,
        }
    if remote_state["pushed"]:
        args = [
            "git",
            "push",
            f"--force-with-lease=refs/tags/{tag_name}:{remote_state['object']}",
            remote,
            f"refs/tags/{tag_name}",
        ]
        pushed = run(args, cwd=root, timeout=120)
        if pushed.returncode != 0:
            return {
                "ok": False,
                "action": "partial",
                "error": (
                    f"{tag_name} was re-signed locally but "
                    f"the tag on {remote} could not be replaced"
                ),
                "output": (pushed.stderr or pushed.stdout).strip(),
                **details,
            }
    return {"ok": True, "action": "resigned", **details}


def _prune_worktree(src: Path, work: Path) -> None:
    """Drop the extracted tree and source tarball after a successful build."""
    shutil.rmtree(src, ignore_errors=True)
    try:
        (work / "source.tar").unlink()
    except OSError:
        pass


def _rewrite_changelog(path: Path, package: str, version: str, series: str) -> None:
    lines = path.read_text(encoding="utf-8").splitlines()
    if not lines:
        raise RuntimeError(f"empty changelog: {path}")
    first = lines[0]
    first = re.sub(r"^(\S+) \([^)]*\)", f"{package} ({version})", first, count=1)
    first = re.sub(r"\)\s+\S+;", f") {series};", first, count=1)
    lines[0] = first
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _prepare_tree(root: Path, series: str, revision: int, config: dict[str, Any]) -> tuple[Path, Path, dict[str, Any]]:
    package = inspect_package(root, config)
    if package.get("errors"):
        raise RuntimeError("; ".join(package["errors"]))
    source = package["source"]
    base = package["baseVersion"]
    profile = profile_for(source, config)
    version = series_version(base, series, revision, bool(profile.get("jammyNative")))
    work = ensure_dir(state_dir() / "builds" / source / version / series)
    src = work / "src"
    if src.exists():
        shutil.rmtree(src)
    ensure_dir(src)

    prefix = git_out(["rev-parse", "--show-prefix"], root).strip()
    archive_ref = f"HEAD:{prefix.rstrip('/')}" if prefix else "HEAD"
    tar_path = work / "source.tar"
    archive = run(["git", "archive", "--format=tar", "-o", str(tar_path), archive_ref], cwd=root, timeout=120)
    if archive.returncode != 0:
        raise RuntimeError(f"git archive failed: {archive.stderr.strip()}")
    extract = run(["tar", "-x", "-C", str(src), "-f", str(tar_path)], timeout=120)
    if extract.returncode != 0:
        raise RuntimeError(f"tar extraction failed: {extract.stderr.strip()}")

    for need in profile.get("sourceNeeds", []):
        source_path = root / need
        target_path = src / need
        if source_path.exists():
            target_path.parent.mkdir(parents=True, exist_ok=True)
            if source_path.is_dir():
                shutil.copytree(source_path, target_path, symlinks=True)
            else:
                shutil.copy2(source_path, target_path)

    _rewrite_changelog(src / "debian" / "changelog", source, version, series)

    head = git_out(["rev-parse", "HEAD"], root)
    tree = git_out(["rev-parse", "HEAD^{tree}"], root)
    tag = f"v{base}"
    tag_object = git_out(["rev-parse", tag], root)
    tag_commit = git_out(["rev-parse", f"{tag}^{{commit}}"], root) if tag_object else ""
    provenance = {
        "schema": 1,
        "package": source,
        "version": version,
        "baseVersion": base,
        "revision": revision,
        "series": series,
        "commit": head,
        "tree": tree,
        "tag": tag,
        "tagObject": tag_object,
        "tagCommit": tag_commit,
        "tagVerified": bool(tag_commit and tag_commit == head and run(["git", "tag", "-v", tag], cwd=root, timeout=20).returncode == 0),
        "branch": git_out(["rev-parse", "--abbrev-ref", "HEAD"], root),
        "remote": git_out(["remote", "get-url", "origin"], root),
        "clean": not git_out(["status", "--porcelain"], root),
        "builtAt": now_iso(),
        "builder": f"release-board/{__version__}",
    }
    write_json_atomic(src / "debian" / "provenance.json", provenance, 0o644)

    binary = str(profile.get("binaryPackage", source))
    install_file = src / "debian" / f"{binary}.install"
    provenance_line = f"debian/provenance.json usr/share/doc/{binary}/"
    if install_file.exists():
        existing = install_file.read_text(encoding="utf-8", errors="replace")
        if provenance_line not in existing:
            install_file.write_text(existing.rstrip() + "\n" + provenance_line + "\n", encoding="utf-8")
    else:
        install_file.write_text(provenance_line + "\n", encoding="utf-8")
    return src, work, provenance


def _revision_for(
    series: str,
    base: str,
    jammy_native: bool,
    data: dict[str, Any] | None,
    ppa: str,
    package: str,
    explicit: int | None,
) -> int:
    if explicit is not None:
        return explicit
    if not data:
        return 1
    status = status_for(data, ppa, package, series, "")
    published = status.get("publishedVersion", "")
    if not published:
        return 1
    return _next_revision(published, base, series, jammy_native)


def _safe_component(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.~-]+", "_", value).strip("_") or "unknown"


def store_attestation(attestation: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
    repo = Path(config.get("ledgerRepo", APP_ROOT)).expanduser()
    if not (repo / ".git").exists():
        return attestation
    relative = (
        Path("release")
        / "attestations"
        / _safe_component(str(attestation.get("package", "")))
        / _safe_component(str(attestation.get("version", "")))
        / _safe_component(str(attestation.get("series", "")))
    )
    destination = repo / relative
    ensure_dir(destination)
    stored = dict(attestation)
    for key, suffix in (("attestation", ".intoto.jsonl"), ("statement", ".slsa.json")):
        source = Path(str(attestation.get(key, "")))
        if source.is_file():
            target = destination / source.name
            shutil.copy2(source, target)
            stored[key] = str(target)
            stored[f"{key}Sha256"] = sha256_file(target)
    stored["stored"] = True
    return stored


def build_source(
    root: Path,
    series_list: list[str] | None = None,
    revision: int | None = None,
    config: dict[str, Any] | None = None,
    tag: bool = True,
) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    first = ensure_first_release(root, config, series=series_list)
    if first.get("action") == "bootstrapped" and not first.get("ok"):
        return {"ok": False, "error": f"first release setup failed: {first.get('error', '')}".strip(), "builds": []}
    if first.get("action") == "not-debian":
        return {"ok": False, "error": first.get("error", "not a Debian source package"), "builds": []}
    package = inspect_package(root, config)
    profile = profile_for(package.get("source", root.name), config)
    series_values = _series_list(profile, series_list)
    if not series_values:
        return {"ok": False, "error": "no series selected", "builds": []}
    if not str(config.get("signKey", "")).strip() and not config.get("allowUnsignedBuilds"):
        return {"ok": False, "error": "no signing key configured; set signKey or allowUnsignedBuilds for local tests", "builds": []}
    if not config.get("allowDirtyBuilds"):
        status = run(["git", "status", "--porcelain"], cwd=root, timeout=30)
        if status.returncode != 0:
            return {
                "ok": False,
                "error": f"cannot read git status: {status.stderr.strip()}",
                "builds": [],
            }
        if status.stdout.strip():
            return {"ok": False, "error": "working tree is dirty; commit or stash before building a release", "builds": []}
    branch = git_out(["rev-parse", "--abbrev-ref", "HEAD"], root)
    if branch != "main":
        return {"ok": False, "error": f"release builds must run from main, not {branch or 'detached HEAD'}", "builds": []}

    if tag:
        tag_result = ensure_tag(root, package.get("baseVersion", ""), config)
        if not tag_result.get("ok"):
            return {"ok": False, "error": f"tag failed: {tag_result.get('message', '')}", "tag": tag_result, "builds": []}
    else:
        existing = package.get("tag", {})
        if not existing.get("present") or not existing.get("signed") or not existing.get("pointsAtHead"):
            return {
                "ok": False,
                "error": f"release tag v{package.get('baseVersion', '?')} must exist, be signed and point at HEAD; run tag or build with --tag",
                "builds": [],
            }

    try:
        launchpad_data = observe(force=True, config=config)
    except Exception:
        launchpad_data = None
    results = []
    for series in series_values:
        try:
            series_revision = _revision_for(
                series,
                package.get("baseVersion", ""),
                bool(profile.get("jammyNative")),
                launchpad_data,
                str(profile.get("ppa")),
                str(package.get("source", "")),
                revision,
            )
            src, work, provenance = _prepare_tree(root, series, series_revision, config)
            env = {"XDG_RUNTIME_DIR": os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")}
            key = str(config.get("signKey", "")).strip()
            command = ["dpkg-buildpackage", "-S", "-sa"]
            command.extend([f"-k{key}"] if key else ["-us", "-uc"])
            started_on = now_iso()
            proc = run(command, cwd=src, timeout=3600, env=env)
            finished_on = now_iso()
            version = provenance["version"]
            changes = work / f"{provenance['package']}_{version}_source.changes"
            dsc = work / f"{provenance['package']}_{version}.dsc"
            buildinfo = work / f"{provenance['package']}_{version}_source.buildinfo"
            artifacts = sorted(
                item
                for item in work.iterdir()
                if item.is_file()
                and item.name.startswith(f"{provenance['package']}_{version}")
                and not item.name.endswith((".intoto.jsonl", ".slsa.json"))
            )
            record = {
                "root": str(root),
                "package": provenance["package"],
                "version": version,
                "baseVersion": provenance["baseVersion"],
                "series": series,
                "revision": series_revision,
                "commit": provenance["commit"],
                "tree": provenance["tree"],
                "tag": provenance["tag"],
                "tagObject": provenance["tagObject"],
                "tagVerified": provenance["tagVerified"],
                "changes": str(changes) if changes.is_file() else "",
                "changesSha256": sha256_file(changes) if changes.is_file() else "",
                "dsc": str(dsc) if dsc.is_file() else "",
                "dscSha256": sha256_file(dsc) if dsc.is_file() else "",
                "buildinfo": str(buildinfo) if buildinfo.is_file() else "",
                "buildinfoSha256": sha256_file(buildinfo) if buildinfo.is_file() else "",
                "provenance": provenance,
                "artifacts": [str(item) for item in artifacts],
            }
            if proc.returncode == 0 and changes.is_file():
                attestation = create_attestation(
                    package=provenance["package"],
                    version=version,
                    base_version=provenance["baseVersion"],
                    series=series,
                    revision=series_revision,
                    source_uri=str(provenance.get("remote") or f"git+{root}"),
                    commit=provenance["commit"],
                    tree=provenance["tree"],
                    tag=provenance["tag"],
                    tag_object=provenance["tagObject"],
                    tag_verified=provenance["tagVerified"],
                    artifacts=[item for item in artifacts if item.is_file()],
                    command=command,
                    started_on=started_on,
                    finished_on=finished_on,
                    builder_version=__version__,
                    output_dir=work,
                    key=key,
                )
                if key and not attestation.get("signed"):
                    raise RuntimeError("SLSA attestation signing failed")
                record["slsa"] = store_attestation(attestation, config)
                record_build(record, config, commit=False)
                _prune_worktree(src, work)
                results.append({"ok": True, "series": series, "record": record, "output": (proc.stdout + proc.stderr).strip()})
            else:
                results.append(
                    {
                        "ok": False,
                        "series": series,
                        "record": record,
                        "output": (proc.stdout + proc.stderr).strip(),
                        "error": f"dpkg-buildpackage exited {proc.returncode}",
                    }
                )
        except Exception as exc:
            results.append({"ok": False, "series": series, "error": str(exc)})
    return {
        "ok": all(item.get("ok") for item in results),
        "root": str(root),
        "package": package.get("source", ""),
        "baseVersion": package.get("baseVersion", ""),
        "untestedSeries": [series for series in series_values if series in profile.get("untested", [])],
        "builds": results,
    }


def push_release(root: Path, config: dict[str, Any] | None = None) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    tag = f"v{package.get('baseVersion', '')}"
    if package.get("errors"):
        return {"ok": False, "error": "packaging preflight failed", "details": package["errors"]}
    if not package.get("tag", {}).get("present") or not package.get("tag", {}).get("signed"):
        return {"ok": False, "error": f"signed release tag {tag} is required"}
    if not package.get("tag", {}).get("pointsAtHead"):
        return {"ok": False, "error": f"release tag {tag} does not point at HEAD"}
    branch = git_out(["rev-parse", "--abbrev-ref", "HEAD"], root)
    if branch != "main":
        return {"ok": False, "error": f"push from main, not {branch or 'detached HEAD'}"}
    remote = root_entry(root, config).get("remote", "origin")
    results = []
    for ref in (branch, tag):
        proc = run(["git", "push", remote, ref], cwd=root, timeout=120)
        results.append({"ref": ref, "ok": proc.returncode == 0, "output": (proc.stdout + proc.stderr).strip()})
        if proc.returncode != 0:
            break
    return {"ok": all(item["ok"] for item in results), "tag": tag, "pushes": results}


def push_tag(root: Path, config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Push the signed release tag without pushing the branch."""
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    if package.get("errors"):
        return {
            "ok": False,
            "error": "packaging preflight failed",
            "details": package["errors"],
        }
    tag = package.get("tag", {})
    tag_name = tag.get("name") or f"v{package.get('baseVersion', '')}"
    if not tag.get("present"):
        return {
            "ok": False,
            "action": "missing",
            "error": f"{tag_name} is missing; create it first",
        }
    if not tag.get("signed"):
        return {
            "ok": False,
            "action": "unsigned",
            "error": f"{tag_name} is not signed; re-sign it first",
        }
    if not tag.get("pointsAtHead"):
        return {
            "ok": False,
            "action": "stale",
            "error": f"{tag_name} does not point at HEAD; repair it first",
        }
    git = inspect_root(root)
    if not git.get("isGit"):
        return {"ok": False, "error": "not a Git repository"}
    if git.get("branch") != "main":
        return {
            "ok": False,
            "error": f"push tags from main, not {git.get('branch') or 'detached HEAD'}",
        }
    remote = str(root_entry(root, config).get("remote") or "origin")
    remote_state = _remote_tag(root, remote, tag_name)
    if not remote_state["known"]:
        return {
            "ok": False,
            "error": f"cannot inspect {remote} tags: {remote_state['error']}",
        }
    if not remote_state["configured"]:
        return {"ok": False, "error": f"remote {remote} is not configured"}
    if remote_state["pushed"]:
        if remote_state["commit"] == str(tag.get("commit", "")):
            return {
                "ok": True,
                "action": "current",
                "tag": tag_name,
                "remote": remote,
                "message": f"{tag_name} is already pushed to {remote}",
            }
        return {
            "ok": False,
            "action": "remote-mismatch",
            "tag": tag_name,
            "remote": remote,
            "error": (
                f"{tag_name} on {remote} points at a different commit; "
                "repair the remote tag instead"
            ),
        }
    proc = run(["git", "push", remote, f"refs/tags/{tag_name}"], cwd=root, timeout=120)
    return {
        "ok": proc.returncode == 0,
        "action": "pushed" if proc.returncode == 0 else "failed",
        "tag": tag_name,
        "remote": remote,
        "output": (proc.stdout + proc.stderr).strip(),
    }


def build_binary(
    root: Path,
    series: str | None = None,
    revision: int | None = None,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    profile = profile_for(package.get("source", root.name), config)
    target_series = series or (profile.get("series") or ["jammy"])[0]
    try:
        launchpad_data = observe(force=True, config=config)
    except Exception:
        launchpad_data = None
    series_revision = _revision_for(
        target_series,
        package.get("baseVersion", ""),
        bool(profile.get("jammyNative")),
        launchpad_data,
        str(profile.get("ppa")),
        str(package.get("source", "")),
        revision,
    )
    try:
        src, work, provenance = _prepare_tree(root, target_series, series_revision, config)
        started_on = now_iso()
        proc = run(["dpkg-buildpackage", "-b", "-us", "-uc"], cwd=src, timeout=3600)
        finished_on = now_iso()
        deb_paths = sorted(item for item in work.glob("*.deb") if item.is_file())
        slsa = create_attestation(
            package=provenance["package"],
            version=provenance["version"],
            base_version=provenance["baseVersion"],
            series=target_series,
            revision=series_revision,
            source_uri=str(provenance.get("remote") or f"git+{root}"),
            commit=provenance["commit"],
            tree=provenance["tree"],
            tag=provenance["tag"],
            tag_object=provenance["tagObject"],
            tag_verified=provenance["tagVerified"],
            artifacts=deb_paths,
            command=["dpkg-buildpackage", "-b", "-us", "-uc"],
            started_on=started_on,
            finished_on=finished_on,
            builder_version=__version__,
            output_dir=work,
            key="",
            build_type="https://github.com/scripting-drafts/Release-Board/slsa/debian-binary/v1",
        )
        if proc.returncode == 0:
            _prune_worktree(src, work)
        return {
            "ok": proc.returncode == 0,
            "package": provenance["package"],
            "version": provenance["version"],
            "series": target_series,
            "provenance": provenance,
            "slsa": slsa,
            "debs": [str(item) for item in deb_paths],
            "output": (proc.stdout + proc.stderr).strip(),
            "returncode": proc.returncode,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def upload(
    root: Path,
    changes: Path,
    config: dict[str, Any] | None = None,
    confirm: bool = False,
) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    changes = changes.expanduser().resolve()
    if not confirm:
        return {"ok": False, "error": "upload requires explicit confirmation"}
    if not changes.is_file():
        return {"ok": False, "error": f"changes file not found: {changes}"}
    check = check_release(root, config, require_tag=True, require_sync=True)
    if not check.get("ok"):
        return {"ok": False, "error": "release preflight failed", "check": check}
    package = check["package"]
    profile = profile_for(package.get("source", root.name), config)
    match = re.match(r"^(?P<package>.+)_(?P<version>.+)_source\.changes$", changes.name)
    if not match:
        return {"ok": False, "error": f"not a source changes file: {changes.name}"}
    upload_package = match.group("package")
    upload_version = match.group("version")
    if upload_package != package["source"]:
        return {"ok": False, "error": f"changes package {upload_package} does not match {package['source']}"}
    if not upload_version.startswith(package["baseVersion"]):
        return {"ok": False, "error": f"changes version {upload_version} does not match base {package['baseVersion']}"}
    series_match = re.search(r"~([a-z]+)1$", upload_version)
    upload_series = series_match.group(1) if series_match else package.get("distribution", "")
    if upload_series not in profile.get("series", []):
        return {"ok": False, "error": f"changes series {upload_series} is not configured for {upload_package}"}
    revision_match = re.search(r"-0ubuntu(\d+)~", upload_version)
    upload_revision = int(revision_match.group(1)) if revision_match else 1
    verify = run(["gpg", "--batch", "--verify", str(changes)], timeout=30)
    if verify.returncode != 0:
        return {"ok": False, "error": "changes file is not signed", "output": (verify.stderr or verify.stdout).strip()}
    target = str(profile.get("ppa", package["source"]))
    proc = run(["dput", target, str(changes)], cwd=root, timeout=900)
    ok = proc.returncode == 0
    result = {
        "ok": ok,
        "target": target,
        "changes": str(changes),
        "changesSha256": sha256_file(changes),
        "output": (proc.stdout + proc.stderr).strip(),
        "returncode": proc.returncode,
    }
    if ok:
        build_entry = next(
            (
                item
                for item in reversed(_ledger_entries(config))
                if item.get("event") == "built"
                and item.get("package") == upload_package
                and item.get("version") == upload_version
                and item.get("changesSha256") == result["changesSha256"]
            ),
            {},
        )
        slsa = build_entry.get("slsa") or {}
        if not slsa.get("attestation"):
            return {
                "ok": False,
                "error": "SLSA provenance is missing for this build; rebuild before uploading",
                "build": build_entry.get("version", ""),
            }
        attestation_path = Path(str(slsa.get("attestation", "")))
        if slsa.get("attestationSha256") and attestation_path.is_file():
            if sha256_file(attestation_path) != slsa["attestationSha256"]:
                return {"ok": False, "error": "SLSA attestation hash mismatch"}
        subject_paths = [Path(str(item)) for item in build_entry.get("artifacts", [])]
        for key in ("changes", "dsc", "buildinfo"):
            value = build_entry.get(key)
            if value:
                subject_paths.append(Path(str(value)))
        verification = verify_attestation(attestation_path, subject_paths)
        if not verification.get("ok") or not verification.get("signed"):
            return {
                "ok": False,
                "error": "SLSA provenance verification failed",
                "checks": verification.get("checks", []),
            }
        record_upload(
            {
                "root": str(root),
                "package": upload_package,
                "version": upload_version,
                "baseVersion": package["baseVersion"],
                "series": upload_series,
                "revision": upload_revision,
                "commit": build_entry.get("commit") or check["git"].get("head", {}).get("sha", ""),
                "tag": build_entry.get("tag", ""),
                "changes": str(changes),
                "changesSha256": result["changesSha256"],
                "dsc": build_entry.get("dsc", ""),
                "dscSha256": build_entry.get("dscSha256", ""),
                "buildinfo": build_entry.get("buildinfo", ""),
                "buildinfoSha256": build_entry.get("buildinfoSha256", ""),
                "artifacts": build_entry.get("artifacts", []),
                "dputTarget": target,
                "slsa": slsa,
            },
            config,
            commit=True,
        )
        result["pruned"] = prune_uploaded_build(changes)
    return result


def built_changes(root: Path, config: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    config = config or load_config()
    changelog = parse_dpkg_changelog(root)
    if not changelog:
        return []
    source = changelog.get("source", "")
    parsed = split_version(changelog.get("version", ""))
    entries = read_ledger(config)
    uploaded = {
        str(item.get("changesSha256", ""))
        for item in entries
        if item.get("event") in {"uploaded", "published"} and item.get("changesSha256")
    }
    builds: dict[tuple[str, str], dict[str, Any]] = {}
    for entry in entries:
        if entry.get("event") != "built":
            continue
        if entry.get("package") != source:
            continue
        if not str(entry.get("version", "")).startswith(parsed["base"]):
            continue
        if str(entry.get("changesSha256", "")) in uploaded:
            continue
        changes = Path(str(entry.get("changes", "")))
        if not changes.is_file():
            continue
        builds[(str(entry.get("series")), str(entry.get("version")))] = entry
    return list(builds.values())


def upload_built(
    root: Path,
    config: dict[str, Any] | None = None,
    confirm: bool = False,
) -> dict[str, Any]:
    config = config or load_config()
    entries = built_changes(root, config)
    if not entries:
        return {"ok": False, "error": "no built source packages for the local version", "uploads": []}
    results = []
    for entry in entries:
        result = upload(root, Path(entry["changes"]), config, confirm=confirm)
        results.append(result)
        if not result.get("ok"):
            break
    return {"ok": all(item.get("ok") for item in results), "uploads": results}


def watch(
    root: Path,
    series_list: list[str] | None = None,
    config: dict[str, Any] | None = None,
    timeout: int = 10800,
    interval: int = 60,
    once: bool = False,
) -> dict[str, Any]:
    config = config or load_config()
    root = root.expanduser().resolve()
    package = inspect_package(root, config)
    profile = profile_for(package.get("source", root.name), config)
    series_values = _series_list(profile, series_list)
    parsed = split_version(package.get("version", ""))
    rows = []
    for series in series_values:
        expected = series_version(parsed["base"], series, parsed["revision"], bool(profile.get("jammyNative")))
        waited = 0
        final = None
        recorded = False
        while True:
            data = observe(force=True, config=config)
            final = status_for(data, str(profile.get("ppa")), package.get("source", ""), series, expected)
            final["expectedVersion"] = expected
            if _published_matches(
                final.get("publishedVersion", ""),
                parsed["base"],
                series,
                bool(profile.get("jammyNative")),
            ):
                evidence = next(
                    (
                        item
                        for item in reversed(read_ledger(config))
                        if item.get("event") in {"built", "uploaded"}
                        and item.get("package") == package["source"]
                        and item.get("series") == series
                        and str(item.get("version", "")).startswith(parsed["base"])
                    ),
                    None,
                )
                if not evidence:
                    final["error"] = "no local build evidence for this publication; ledger not updated"
                    break
                record_published(
                    {
                        "root": str(root),
                        "package": package["source"],
                        "version": final.get("publishedVersion", expected),
                        "baseVersion": parsed["base"],
                        "series": series,
                        "revision": evidence.get("revision", parsed["revision"]),
                        "commit": evidence.get("commit", ""),
                        "tag": evidence.get("tag", ""),
                        "changes": evidence.get("changes", ""),
                        "changesSha256": evidence.get("changesSha256", ""),
                        "dsc": evidence.get("dsc", ""),
                        "dscSha256": evidence.get("dscSha256", ""),
                        "buildinfo": evidence.get("buildinfo", ""),
                        "buildinfoSha256": evidence.get("buildinfoSha256", ""),
                        "artifacts": evidence.get("artifacts", []),
                        "slsa": evidence.get("slsa", {}),
                        "sourceId": (final.get("publishedSource") or {}).get("id", ""),
                        "buildIds": [item.get("id") for item in final.get("builds", [])],
                        "publishedVersion": final.get("publishedVersion", ""),
                    },
                    config,
                    commit=True,
                )
                recorded = True
                break
            if final.get("state") == "failed":
                break
            if once:
                break
            if waited >= timeout:
                break
            time.sleep(interval)
            waited += interval
        rows.append(
            {
                "series": series,
                "expectedVersion": expected,
                "final": final,
                "ok": bool(
                    recorded
                    and final
                    and _published_matches(
                        final.get("publishedVersion", ""),
                        parsed["base"],
                        series,
                        bool(profile.get("jammyNative")),
                    )
                ),
            }
        )
    return {
        "ok": True if once else all(item["ok"] for item in rows),
        "singleShot": once,
        "package": package.get("source", ""),
        "series": rows,
    }
