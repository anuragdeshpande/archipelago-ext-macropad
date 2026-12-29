#!/usr/bin/env python3
"""Prune old GitHub Actions artifacts (keep <= N newest active) and stale tag caches.

Uses only the Python standard library and the GitHub REST API.
Never deletes branch caches (e.g. `refs/heads/main`) — only tag-ref caches when
`--prune-tag-caches` is explicitly enabled.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.error
import urllib.request
from typing import Any, Protocol


def _artifact_sort_key(artifact: dict[str, Any]) -> tuple[str, int]:
    return (str(artifact.get("created_at") or ""), int(artifact.get("id") or 0))


def measure_incoming_bytes(paths: list[str] | None) -> int:
    """Sum unique file sizes across files, glob patterns, and directories."""
    if not paths:
        return 0
    seen: set[Path] = set()
    total = 0
    for raw in paths:
        if not raw:
            continue
        matches = glob.glob(raw, recursive=True)
        candidates = [Path(m) for m in matches] if matches else [Path(raw)]
        for cand in candidates:
            if not cand.exists():
                continue
            files = [cand] if cand.is_file() else [p for p in cand.rglob("*") if p.is_file()]
            for f in files:
                try:
                    resolved = f.resolve()
                    if resolved in seen:
                        continue
                    seen.add(resolved)
                    total += resolved.stat().st_size
                except OSError:
                    continue
    return total


def parse_bump_oldest(raw: str, total_active: int) -> int:
    """Parse --bump-oldest value ('all' or non-negative integer)."""
    text = str(raw).strip().lower()
    if text == "all":
        return max(total_active, 0)
    value = int(text)
    if value < 0:
        raise ValueError("--bump-oldest must be >= 0 or 'all'")
    return value


def select_artifacts_to_delete(
    artifacts: list[dict[str, Any]],
    keep: int,
    max_total_bytes: int | None = None,
    incoming_bytes: int = 0,
    bump_oldest: int = 0,
) -> list[dict[str, Any]]:
    """Return active artifacts to delete, ordered oldest-first.

    Eviction rules (applied in order, regardless of age):
      1. Drop active entries beyond the newest `keep`.
      2. If `max_total_bytes` is set and `kept_bytes + incoming_bytes > max_total_bytes`,
         evict the oldest remaining entries until projected size fits (or none remain).
      3. If `bump_oldest > 0` (reactive quota recovery), evict up to `bump_oldest`
         additional oldest remaining entries.
    """
    active = [a for a in artifacts if not a.get("expired", False)]
    active.sort(key=_artifact_sort_key)  # oldest-first
    keep_count = max(keep, 0)
    if keep_count == 0:
        return list(active)
    overflow_count = max(0, len(active) - keep_count)
    to_delete = active[:overflow_count]
    kept = active[overflow_count:]

    if max_total_bytes is not None:
        kept_bytes = sum(int(a.get("size_in_bytes") or 0) for a in kept)
        projected = kept_bytes + max(incoming_bytes, 0)
        while kept and projected > max_total_bytes:
            evicted = kept.pop(0)
            to_delete.append(evicted)
            projected -= int(evicted.get("size_in_bytes") or 0)

    if bump_oldest > 0 and kept:
        extra = min(bump_oldest, len(kept))
        to_delete.extend(kept[:extra])

    return to_delete


def is_tag_cache_ref(ref: str) -> bool:
    """Return True strictly for Git tag cache refs (including GH Actions' `refs/heads/refs/tags/*`)."""
    return ref.startswith("refs/tags/") or ref.startswith("refs/heads/refs/tags/")


def select_tag_caches_to_delete(caches: list[dict[str, Any]], keep_tag_caches: int) -> list[dict[str, Any]]:
    """Return tag-scoped Actions caches beyond the most recently used `keep_tag_caches` entries."""
    tag_caches = [c for c in caches if is_tag_cache_ref(str(c.get("ref") or ""))]
    tag_caches.sort(
        key=lambda c: (
            str(c.get("last_accessed_at") or c.get("created_at") or ""),
            int(c.get("id") or 0),
        ),
        reverse=True,
    )
    return tag_caches[max(keep_tag_caches, 0):]


class GitHubActionsClient(Protocol):
    def list_artifacts(self, repo: str) -> list[dict[str, Any]]: ...
    def delete_artifact(self, repo: str, artifact_id: int) -> bool: ...
    def list_caches(self, repo: str) -> list[dict[str, Any]]: ...
    def delete_cache(self, repo: str, cache_id: int) -> bool: ...


class UrllibGitHubActionsClient:
    """Minimal GitHub REST API client using stdlib `urllib.request`."""

    def __init__(self, token: str, api_base: str = "https://api.github.com") -> None:
        self._token = token
        self._api_base = api_base.rstrip("/")

    def _request(self, method: str, path: str) -> tuple[int, Any]:
        url = f"{self._api_base}{path}"
        headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self._token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "archipelago-artifact-pruner",
        }
        req = urllib.request.Request(url, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw.strip() else None)
        except urllib.error.HTTPError as err:
            if err.code == 404 and method == "DELETE":
                return 404, None
            body = err.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"GitHub API {method} {path} failed ({err.code}): {body}") from err

    def _paginate(self, path: str, list_key: str) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        page = 1
        while True:
            sep = "&" if "?" in path else "?"
            _, payload = self._request("GET", f"{path}{sep}per_page=100&page={page}")
            items = (payload or {}).get(list_key) or []
            results.extend(items)
            if len(items) < 100:
                break
            page += 1
        return results

    def list_artifacts(self, repo: str) -> list[dict[str, Any]]:
        return self._paginate(f"/repos/{repo}/actions/artifacts", "artifacts")

    def delete_artifact(self, repo: str, artifact_id: int) -> bool:
        status, _ = self._request("DELETE", f"/repos/{repo}/actions/artifacts/{artifact_id}")
        return status in (200, 204)

    def list_caches(self, repo: str) -> list[dict[str, Any]]:
        return self._paginate(f"/repos/{repo}/actions/caches", "actions_caches")

    def delete_cache(self, repo: str, cache_id: int) -> bool:
        status, _ = self._request("DELETE", f"/repos/{repo}/actions/caches/{cache_id}")
        return status in (200, 204)


def resolve_token(explicit_token: str | None) -> str:
    if explicit_token:
        return explicit_token.strip()
    for env_key in ("GH_TOKEN", "GITHUB_TOKEN"):
        value = os.environ.get(env_key, "").strip()
        if value:
            return value
    try:
        out = subprocess.check_output(["gh", "auth", "token"], text=True, stderr=subprocess.DEVNULL).strip()
        if out:
            return out
    except (OSError, subprocess.CalledProcessError):
        pass
    raise RuntimeError("No GitHub token found. Set GH_TOKEN/GITHUB_TOKEN, pass --token, or sign in with `gh auth login`.")


def prune_repo(
    client: GitHubActionsClient,
    repo: str,
    keep: int = 5,
    max_total_bytes: int | None = None,
    incoming_bytes: int = 0,
    bump_oldest: int = 0,
    prune_tag_caches: bool = False,
    keep_tag_caches: int = 2,
    prune_caches_matching: list[str] | None = None,
    dry_run: bool = False,
) -> dict[str, int]:
    """Prune stale artifacts (and optionally tag/matching caches) and return summary metrics."""
    artifacts = client.list_artifacts(repo)
    to_delete_artifacts = select_artifacts_to_delete(
        artifacts,
        keep=keep,
        max_total_bytes=max_total_bytes,
        incoming_bytes=incoming_bytes,
        bump_oldest=bump_oldest,
    )
    artifact_bytes = 0
    deleted_artifacts = 0
    for item in to_delete_artifacts:
        aid = int(item["id"])
        size = int(item.get("size_in_bytes") or 0)
        artifact_bytes += size
        label = f"{item.get('name')} (id={aid}, {size / 1048576:.1f} MiB, created={item.get('created_at')})"
        if dry_run:
            print(f"[dry-run] Would delete artifact: {label}")
        elif client.delete_artifact(repo, aid):
            deleted_artifacts += 1
            print(f"Deleted artifact: {label}")
        else:
            print(f"Artifact already absent: {label}")

    deleted_caches = 0
    cache_bytes = 0
    to_delete_caches: list[dict[str, Any]] = []
    match_tokens = [tok for tok in (prune_caches_matching or []) if tok]
    if prune_tag_caches or match_tokens:
        caches = client.list_caches(repo)
        seen_cache_ids: set[int] = set()
        if prune_tag_caches:
            for c in select_tag_caches_to_delete(caches, keep_tag_caches=keep_tag_caches):
                cid = int(c["id"])
                if cid not in seen_cache_ids:
                    seen_cache_ids.add(cid)
                    to_delete_caches.append(c)
        if match_tokens:
            for c in caches:
                cid = int(c["id"])
                key = str(c.get("key") or "")
                if cid not in seen_cache_ids and any(tok in key for tok in match_tokens):
                    seen_cache_ids.add(cid)
                    to_delete_caches.append(c)
        for cache in to_delete_caches:
            cid = int(cache["id"])
            size = int(cache.get("size_in_bytes") or 0)
            cache_bytes += size
            label = f"{cache.get('ref')} / {cache.get('key')} (id={cid}, {size / 1048576:.1f} MiB)"
            if dry_run:
                print(f"[dry-run] Would delete cache: {label}")
            elif client.delete_cache(repo, cid):
                deleted_caches += 1
                print(f"Deleted cache: {label}")
            else:
                print(f"Cache already absent: {label}")

    active_artifacts = sum(1 for a in artifacts if not a.get("expired", False))
    budget_note = f"{max_total_bytes / 1048576:.1f} MiB" if max_total_bytes is not None else "unbounded"
    print(
        f"Summary ({repo}): active_artifacts={active_artifacts}, keep={keep}, budget={budget_note}, "
        f"incoming={incoming_bytes / 1048576:.1f} MiB, bump_oldest={bump_oldest}, "
        f"artifacts_matched={len(to_delete_artifacts)} ({artifact_bytes / 1048576:.1f} MiB), "
        f"caches_matched={len(to_delete_caches)} ({cache_bytes / 1048576:.1f} MiB), dry_run={dry_run}"
    )
    return {
        "active_artifacts": active_artifacts,
        "artifacts_matched": len(to_delete_artifacts),
        "artifacts_deleted": deleted_artifacts,
        "artifact_bytes": artifact_bytes,
        "tag_caches_matched": len(to_delete_caches),
        "tag_caches_deleted": deleted_caches,
        "cache_bytes": cache_bytes,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prune old GitHub Actions artifacts and stale caches.")
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""), help="Target repo (owner/name)")
    parser.add_argument("--keep", type=int, default=5, help="Newest active artifacts to keep (default: 5)")
    parser.add_argument("--max-total-mb", type=float, default=None, help="Dynamic max total active artifact size in MiB")
    parser.add_argument("--incoming-bytes", type=int, default=0, help="Explicit incoming artifact byte count")
    parser.add_argument("--incoming-path", action="append", default=[], help="File/dir/glob to measure incoming upload size (repeatable)")
    parser.add_argument("--bump-oldest", default="0", help="Extra oldest active artifacts to evict regardless of age ('all' or N)")
    parser.add_argument("--prune-tag-caches", action="store_true", help="Also prune old tag-scoped Actions caches")
    parser.add_argument("--keep-tag-caches", type=int, default=2, help="Newest tag caches to keep (default: 2)")
    parser.add_argument("--prune-caches-matching", action="append", default=[], help="Delete caches whose key contains this substring (repeatable)")
    parser.add_argument("--token", default=None, help="Optional explicit GitHub API token")
    parser.add_argument("--dry-run", action="store_true", help="Log planned deletions without deleting anything")
    args = parser.parse_args(argv)

    if not args.repo or "/" not in args.repo:
        print("Error: --repo <owner/name> (or GITHUB_REPOSITORY) is required.", file=sys.stderr)
        return 2

    max_total_bytes = int(args.max_total_mb * 1048576) if args.max_total_mb is not None else None
    incoming_bytes = max(args.incoming_bytes, 0) + measure_incoming_bytes(args.incoming_path)
    token = resolve_token(args.token)
    client = UrllibGitHubActionsClient(token=token)
    active_count = sum(1 for a in client.list_artifacts(args.repo) if not a.get("expired", False)) if str(args.bump_oldest).strip().lower() == "all" else 0
    bump_oldest = parse_bump_oldest(args.bump_oldest, active_count)
    prune_repo(
        client=client,
        repo=args.repo,
        keep=args.keep,
        max_total_bytes=max_total_bytes,
        incoming_bytes=incoming_bytes,
        bump_oldest=bump_oldest,
        prune_tag_caches=args.prune_tag_caches,
        keep_tag_caches=args.keep_tag_caches,
        prune_caches_matching=args.prune_caches_matching,
        dry_run=args.dry_run,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
