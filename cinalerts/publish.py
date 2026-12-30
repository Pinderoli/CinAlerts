"""Upload scan results to the Cloudflare site (see worker/), which stores them and sends alerts."""

from __future__ import annotations

import logging
import os
from pathlib import Path

from curl_cffi import requests

from . import http

log = logging.getLogger(__name__)


def upload(files: list[Path]) -> bool:
    """Upload chain files. A failure is logged, not raised, so the rest of the scan still counts."""
    url = os.environ.get("CINALERTS_API_URL", "").rstrip("/")
    token = os.environ.get("CINALERTS_INGEST_TOKEN")
    if not url or not token:
        log.info("CINALERTS_API_URL or CINALERTS_INGEST_TOKEN not set, so nothing uploaded")
        return False
    ok = True
    s = requests.Session(timeout=http.TIMEOUT, http_version="v1")  # our own site, so no need to look like Chrome
    for f in files:
        try:
            r = http.request(
                s,
                "PUT",
                f"{url}/api/chains/{f.stem}",
                data=f.read_bytes(),
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
            log.info("Uploaded %s: %s", f.stem, "stored" if r.json()["stored"] else "site already has newer data")
        except Exception as e:
            ok = False
            log.error("Uploading %s failed: %s", f.stem, e)
    return ok
