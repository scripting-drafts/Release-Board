"""Inspect and flush the local Release Board state directory."""

from __future__ import annotations

import json
import os
import shutil
import stat
from pathlib import Path
from typing import Any

from .config import load_config
from .trace import read_ledger
from .util import state_dir

CATEGORIES = ("builds", "diffs", "pipelines")


def human_bytes(value: int) -> str:
    amount = float(max(0, int(value)))
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if amount < 1024 or unit == "TB":
            return f"{int(amount)} B" if unit == "B" else f"{amount:.1f} {unit}"
        amount /= 1024
    return f"{int(amount)} B"


def _entries(path: Path) -> list[Path]:
    try:
        with os.scandir(path) as scan:
            return sorted((Path(item.path) for item in scan), key=lambda item: item.name)
    except OSError:
        return []


def _tree_size(path: Path) -> tuple[int, int]:
    """Return (bytes, files) without following symlinks."""
    try:
        info = path.lstat()
    except OSError:
        return 0, 0
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        return info.st_size, 1
    total = 0
    files = 0
    pending = [path]
    while pending:
        current = pending.pop()
        try:
            with os.scandir(current) as scan:
                for item in scan:
                    try:
                        if item.is_dir(follow_symlinks=False):
                            pending.append(Path(item.path))
                        else:
                            total += item.stat(follow_symlinks=False).st_size
                            files += 1
                    except OSError:
                        continue
        except OSError:
            continue
    return total, files


def _state_root() -> Path:
    base = state_dir()
    if base.is_symlink():
        raise ValueError("state directory is a symlink; refusing to flush")
    resolved = base.resolve()
    if resolved == Path(resolved.anchor) or resolved == Path.home():
        raise ValueError(f"refusing to flush unsafe state directory: {base}")
    return base


def state_usage() -> dict[str, Any]:
    base = state_dir()
    categories: list[dict[str, Any]] = []
    known = set(CATEGORIES)
    total_bytes = 0
    total_files = 0
    for name in CATEGORIES:
        path = base / name
        size, files = _tree_size(path)
        categories.append(
            {
                "name": name,
                "path": str(path),
                "present": os.path.lexists(path),
                "bytes": size,
                "files": files,
            }
        )
        total_bytes += size
        total_files += files
    other_bytes = 0
    other_files = 0
    other_names: list[str] = []
    if base.is_dir() and not base.is_symlink():
        for entry in _entries(base):
            if entry.name in known:
                continue
            size, files = _tree_size(entry)
            other_bytes += size
            other_files += files
            other_names.append(entry.name)
    if other_names:
        categories.append(
            {
                "name": "other",
                "path": str(base),
                "present": True,
                "bytes": other_bytes,
                "files": other_files,
                "entries": other_names,
            }
        )
        total_bytes += other_bytes
        total_files += other_files
    return {
        "stateDir": str(base),
        "categories": categories,
        "totalBytes": total_bytes,
        "totalFiles": total_files,
    }


def _consumed_builds(config: dict[str, Any]) -> set[tuple[str, str, str]]:
    consumed: set[tuple[str, str, str]] = set()
    for entry in read_ledger(config):
        if entry.get("event") not in {"uploaded", "published"}:
            continue
        consumed.add(
            (
                str(entry.get("package", "")),
                str(entry.get("version", "")),
                str(entry.get("series", "")),
            )
        )
    return consumed


def _remove(path: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_dir():
            path.unlink(missing_ok=True)
        else:
            shutil.rmtree(path)
        return True
    except OSError:
        return False


def _remove_if_empty(path: Path) -> None:
    try:
        if path.is_dir() and not any(path.iterdir()):
            path.rmdir()
    except OSError:
        pass


def prune_uploaded_build(changes: Path) -> dict[str, Any]:
    """Remove the series build directory that held an uploaded changes file."""
    try:
        candidate = Path(changes).expanduser().resolve()
    except OSError:
        return {"pruned": False, "reason": "cannot resolve changes path"}
    builds = state_dir() / "builds"
    if builds.is_symlink():
        return {"pruned": False, "reason": "builds directory is a symlink"}
    try:
        builds_resolved = builds.resolve()
        series_dir = candidate.parent
        relative = series_dir.relative_to(builds_resolved)
    except (OSError, ValueError):
        return {"pruned": False, "reason": "changes file is outside the local build state"}
    if len(relative.parts) != 3:
        return {"pruned": False, "reason": "changes file is not in a series build directory"}
    if not series_dir.is_dir() or series_dir.is_symlink():
        return {"pruned": False, "reason": "build directory is not removable"}
    size, files = _tree_size(series_dir)
    if not _remove(series_dir):
        return {"pruned": False, "reason": "could not remove build directory"}
    _remove_if_empty(series_dir.parent)
    _remove_if_empty(series_dir.parent.parent)
    _remove_if_empty(builds)
    return {"pruned": True, "path": str(series_dir), "bytes": size, "files": files}


def _pipeline_completed(path: Path) -> bool:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("status") == "completed"


def flush_state(
    *,
    keep_pending: bool = False,
    dry_run: bool = False,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Remove local state.

    With ``keep_pending`` only builds whose exact package/version/series was
    already uploaded or published are removed. Builds the ledger does not
    prove consumed, unfinished pipeline snapshots and unknown files are kept.
    """
    base = _state_root()
    if not base.is_dir():
        return {
            "ok": True,
            "dryRun": dry_run,
            "keepPending": keep_pending,
            "stateDir": str(base),
            "removed": [],
            "kept": [],
            "removedBytes": 0,
            "removedFiles": 0,
            "keptBytes": 0,
            "errors": [],
        }

    removed: list[dict[str, Any]] = []
    kept: list[dict[str, Any]] = []
    errors: list[str] = []
    removed_bytes = 0
    removed_files = 0
    kept_bytes = 0

    def dispose(path: Path, category: str, reason: str = "") -> None:
        nonlocal removed_bytes, removed_files
        size, files = _tree_size(path)
        if not dry_run and not _remove(path):
            errors.append(f"could not remove {path}")
            return
        removed_bytes += size
        removed_files += files
        removed.append(
            {
                "category": category,
                "path": str(path),
                "bytes": size,
                "files": files,
                "reason": reason,
            }
        )

    def retain(path: Path, reason: str) -> None:
        nonlocal kept_bytes
        size, _files = _tree_size(path)
        kept_bytes += size
        kept.append({"path": str(path), "bytes": size, "reason": reason})

    consumed = _consumed_builds(config or load_config()) if keep_pending else set()
    builds = base / "builds"
    pipelines = base / "pipelines"
    for entry in _entries(base):
        if entry.name == "builds" and keep_pending:
            if not entry.is_dir() or entry.is_symlink():
                retain(entry, "unknown build entry")
                continue
            for package_dir in _entries(entry):
                if not package_dir.is_dir() or package_dir.is_symlink():
                    retain(package_dir, "unknown build entry")
                    continue
                for version_dir in _entries(package_dir):
                    if not version_dir.is_dir() or version_dir.is_symlink():
                        retain(version_dir, "unknown build entry")
                        continue
                    for series_dir in _entries(version_dir):
                        if not series_dir.is_dir() or series_dir.is_symlink():
                            retain(series_dir, "unknown build entry")
                            continue
                        key = (package_dir.name, version_dir.name, series_dir.name)
                        if key in consumed:
                            dispose(series_dir, entry.name, "uploaded or published")
                        else:
                            retain(series_dir, "not uploaded yet")
                    if not dry_run:
                        _remove_if_empty(version_dir)
                if not dry_run:
                    _remove_if_empty(package_dir)
            continue
        if entry.name == "pipelines" and keep_pending:
            if not entry.is_dir() or entry.is_symlink():
                retain(entry, "unknown pipeline entry")
                continue
            for pipeline in _entries(entry):
                if pipeline.is_file() and not pipeline.is_symlink() and _pipeline_completed(pipeline):
                    dispose(pipeline, entry.name, "completed pipeline")
                else:
                    retain(pipeline, "pipeline needs attention")
            continue
        dispose(entry, "other" if entry.name not in CATEGORIES else entry.name)

    if keep_pending and not dry_run:
        _remove_if_empty(builds)
        _remove_if_empty(pipelines)

    return {
        "ok": not errors,
        "dryRun": dry_run,
        "keepPending": keep_pending,
        "stateDir": str(base),
        "removed": removed,
        "kept": kept,
        "removedBytes": removed_bytes,
        "removedFiles": removed_files,
        "keptBytes": kept_bytes,
        "errors": errors,
    }
