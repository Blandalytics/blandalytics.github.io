"""Read the site's R2 bucket (blandalytics-live) without its public address.

The build scripts name the bucket's files by URL, https://data.blandalytics.com/<key>. mount(session)
keeps those URLs and changes where they go: with the R2 keys in the environment (R2_ACCOUNT_ID,
R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, as the workflows set them) a GET or HEAD is signed and sent to
the bucket's own S3 API, past the edge cache, so it works once the public address is closed. Without
the keys nothing changes: the request goes to the public address.

wrangler_get() is the same read for the scripts that run on a computer signed in to wrangler.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

import requests
from requests.adapters import HTTPAdapter

URL = "https://data.blandalytics.com/"
BUCKET = "blandalytics-live"
KEYS = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")


class _Signed(HTTPAdapter):
    """Sends a request for URL + key to the bucket. The signature goes in headers, not the address,
    so an error message or a log never shows it."""

    def send(self, request, **kw):
        from botocore.auth import S3SigV4Auth
        from botocore.awsrequest import AWSRequest
        from botocore.credentials import Credentials

        if request.method not in ("GET", "HEAD"):
            raise ValueError(f"the bucket is read-only here: {request.method}")
        account, key_id, secret = (os.environ[k] for k in KEYS)
        key = quote(unquote(urlsplit(request.url).path.lstrip("/")), safe="/-_.~")
        url = f"https://{account}.r2.cloudflarestorage.com/{BUCKET}/{key}"
        signed = AWSRequest(method=request.method, url=url)
        S3SigV4Auth(Credentials(key_id, secret), "s3", "auto").add_auth(signed)
        out = request.copy()
        out.url = url
        out.headers.update(dict(signed.headers))
        return super().send(out, **kw)


def mount(session: requests.Session) -> requests.Session:
    """The session, reading the bucket's files directly if the keys are set."""
    if all(os.environ.get(k) for k in KEYS):
        session.mount(URL, _Signed())
    return session


def wrangler_get(key: str, wrangler: list[str], cwd: str | Path | None = None) -> bytes | None:
    """An object's bytes through a wrangler login; None if the bucket doesn't have it. Any other
    failure raises, so a caller never mistakes one for a missing file."""
    run = subprocess.run([*wrangler, "r2", "object", "get", f"{BUCKET}/{key}", "--pipe", "--remote"],
                         cwd=cwd, capture_output=True, check=False)  # fmt: skip
    if run.returncode == 0:
        return run.stdout
    err = (run.stderr + run.stdout).decode("utf-8", "replace")
    if "The specified key does not exist" in err:
        return None
    raise RuntimeError(f"wrangler get {key} failed:\n{err}")
