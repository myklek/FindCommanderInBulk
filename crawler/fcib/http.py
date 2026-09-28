"""Polite HTTP client: honest User-Agent, rate limit, on-disk cache, request budget.

Every successful response is cached on disk, so an interrupted crawl resumes
where it stopped and repeated runs cost zero requests unless the cache is
older than ``max_age_days``.
"""

from __future__ import annotations

import gzip
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

USER_AGENT = "FindCommanderInBulk/0.1 (personal, non-commercial; slow crawler)"


class BudgetExhausted(Exception):
    """Raised when the per-run request budget is used up."""


class Blocked(Exception):
    """Raised when the server looks like it is refusing us (repeated 403/429)."""


class PoliteClient:
    def __init__(
        self,
        cache_dir: Path,
        min_interval: float = 2.0,
        jitter: float = 1.0,
        max_requests: int | None = None,
        max_age_days: float | None = None,
        max_retries: int = 4,
    ) -> None:
        self.cache_dir = cache_dir
        self.min_interval = min_interval
        self.jitter = jitter
        self.max_requests = max_requests
        self.max_age_days = max_age_days
        self.max_retries = max_retries
        self.requests_made = 0
        self._last_request = 0.0
        self._consecutive_denied = 0

    # -- cache -----------------------------------------------------------------

    def _cache_path(self, key: str) -> Path:
        return self.cache_dir / f"{key}.json.gz"

    def _missing_path(self, key: str) -> Path:
        return self.cache_dir / f"{key}.missing"

    def _fresh(self, path: Path) -> bool:
        if not path.exists():
            return False
        if self.max_age_days is None:
            return True
        return (time.time() - path.stat().st_mtime) < self.max_age_days * 86400

    def cached(self, key: str) -> bool:
        return self._fresh(self._cache_path(key)) or self._fresh(self._missing_path(key))

    # -- network ---------------------------------------------------------------

    def _wait_turn(self) -> None:
        wait = self._last_request + self.min_interval + random.uniform(0, self.jitter) - time.monotonic()
        if wait > 0:
            time.sleep(wait)

    def _open(self, url: str, accept: str = "application/json"):
        if self.max_requests is not None and self.requests_made >= self.max_requests:
            raise BudgetExhausted(f"request budget of {self.max_requests} used up")
        self._wait_turn()
        self.requests_made += 1
        self._last_request = time.monotonic()
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": accept})
        return urllib.request.urlopen(req, timeout=60)

    def get_json(self, url: str, key: str) -> dict | None:
        """Return parsed JSON for ``url``, using the cache under ``key``.

        Returns None when the page does not exist (404/403 from EDHREC's S3-backed
        CDN); that outcome is cached too so it is not retried every run.
        """
        path = self._cache_path(key)
        if self._fresh(path):
            with gzip.open(path, "rt", encoding="utf-8") as f:
                return json.load(f)
        if self._fresh(self._missing_path(key)):
            return None

        for attempt in range(self.max_retries + 1):
            try:
                with self._open(url) as resp:
                    body = resp.read()
                self._consecutive_denied = 0
                break
            except urllib.error.HTTPError as e:
                if e.code in (403, 404):
                    self._consecutive_denied += 1
                    if self._consecutive_denied >= 5:
                        raise Blocked(f"{self._consecutive_denied} denied responses in a row; last {url}")
                    self._write_missing(key)
                    return None
                if e.code == 429 or e.code >= 500:
                    delay = _retry_after(e) or 30 * 2**attempt
                    print(f"  HTTP {e.code} for {url}; sleeping {delay:.0f}s", file=sys.stderr)
                    time.sleep(delay)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError) as e:
                delay = 15 * 2**attempt
                print(f"  network error {e} for {url}; sleeping {delay:.0f}s", file=sys.stderr)
                time.sleep(delay)
        else:
            raise Blocked(f"giving up on {url} after {self.max_retries} retries")

        data = json.loads(body)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        with gzip.open(tmp, "wt", encoding="utf-8") as f:
            json.dump(data, f, separators=(",", ":"))
        os.replace(tmp, path)
        return data

    def _write_missing(self, key: str) -> None:
        p = self._missing_path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()

    def download(self, url: str, dest: Path) -> Path:
        """Stream a (large) file to ``dest`` unless it already exists."""
        if dest.exists():
            return dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(dest.suffix + ".part")
        with self._open(url, accept="*/*") as resp, open(tmp, "wb") as f:
            while chunk := resp.read(1 << 20):
                f.write(chunk)
        os.replace(tmp, dest)
        return dest


def _retry_after(e: urllib.error.HTTPError) -> float | None:
    value = e.headers.get("Retry-After") if e.headers else None
    try:
        return float(value) if value else None
    except ValueError:
        return None
