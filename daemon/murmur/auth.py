"""Azure credentials: Entra ID tokens from the Azure CLI, or an API key from the environment.

``TokenProvider`` (docs/DAEMON-INTERNALS.md §B):

* entra mode (default): ``az account get-access-token --scope <scope> -o json`` run as an async
  subprocess (~0.3 s), cached per scope with its expiry. ``prime()`` fetches at startup, so the
  hot path (``get()`` / ``headers()``) never shells out; ``start_background_refresh()`` renews
  the token at least ``REFRESH_MARGIN_S`` (10 min) before it expires. The Azure CLI may hand back
  its own cached token while that one still has more than ~5 min left, so near expiry the refresh
  polls every ``POLL_S`` until a fresher token arrives.
* key mode (``azure.auth = "key"``): the key comes from env ``MURMUR_AZURE_KEY`` only; it is never
  read from or written to a file.

``status`` is "ok" | "checking" | "expired" | "error" with a human hint in ``message`` ("Run az login");
"checking" only before the first fetch finished (daemon start-up), so a UI can render it neutrally.
Secrets never reach logs, exceptions or ``repr()``; az error text is scrubbed before use.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from pathlib import Path
from collections.abc import Callable
from dataclasses import dataclass, field

from .config import AzureConfig

log = logging.getLogger("murmur.auth")

COGNITIVE_SCOPE = "https://cognitiveservices.azure.com/.default"

REFRESH_MARGIN_S = 600.0    # renew at least this long before expiry
MIN_VALID_S = 60.0          # get() refreshes inline when less than this is left
POLL_S = 45.0               # retry cadence while az still returns its cached (old) token
RETRY_MIN_S = 30.0          # backoff after a failed refresh ...
RETRY_MAX_S = 300.0         # ... doubling up to this
AZ_TIMEOUT_S = 60.0
KEY_ENV = "MURMUR_AZURE_KEY"

# AAD errors that mean "the sign-in itself is gone, the user must run az login again".
_RELOGIN_HINTS = ("az login", "aadsts700082", "aadsts50173", "aadsts50078", "aadsts50076",
                  "aadsts70043", "aadsts700084", "interaction_required", "refresh token has expired",
                  "please run 'az login'")


class AuthError(Exception):
    """No usable credential (message is safe to show: it never contains a secret)."""


def redact(text: str) -> str:
    """Scrub bearer tokens, JWTs and key-like strings from free text (az stderr, exceptions)."""
    text = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9\-_.=~+/]+", r"\1<redacted>", text)
    text = re.sub(r"eyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]*", "<jwt-redacted>", text)
    text = re.sub(r'(?i)("?(?:accessToken|access_token|api-key|api_key|key1|key2)"?\s*[:=]\s*)"?[^"\s,}]+"?',
                  r"\1<redacted>", text)
    text = re.sub(r"\b[0-9a-fA-F]{32}\b|\b[A-Za-z0-9]{84}\b", "<key-redacted>", text)
    return text


@dataclass
class _Token:
    value: str = field(repr=False)
    expires_on: float          # epoch seconds

    def left(self) -> float:
        return self.expires_on - time.time()


def _parse_az_json(out: str) -> _Token:
    d = json.loads(out)
    value = d.get("accessToken") or ""
    if not value:
        raise ValueError("no accessToken in az output")
    exp = d.get("expires_on")
    if exp is None:
        # older CLI: "expiresOn": "2026-11-20 01:23:45.000000" in local time
        exp = time.mktime(time.strptime(str(d["expiresOn"]).split(".")[0], "%Y-%m-%d %H:%M:%S"))
    return _Token(value, float(exp))


class TokenProvider:
    """Cached Azure credentials for every backend (see module docstring)."""

    def __init__(self, cfg: AzureConfig, *, az: str = "az") -> None:
        self.cfg = cfg
        self.mode = cfg.auth if cfg.auth in ("key", "harbor") else "entra"
        self.status = "checking"          # until the first token fetch (or key check) finishes
        self.message = "Checking Azure sign-in"
        self.last_fetch_ms: float | None = None
        self._az = az
        self._tokens: dict[str, _Token] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._refresh_task: asyncio.Task | None = None
        self._listeners: list[Callable[[], None]] = []
        self._failures = 0
        self._relogin = False

    def __repr__(self) -> str:   # never show a token or key
        return f"<TokenProvider mode={self.mode} status={self.status} scopes={sorted(self._tokens)}>"

    # ------------------------------------------------------------------ status
    def add_listener(self, cb: Callable[[], None]) -> None:
        """``cb()`` is called (on the event loop) whenever ``status`` or ``message`` changes."""
        self._listeners.append(cb)

    def _set_status(self, status: str, message: str = "") -> None:
        if (status, message) == (self.status, self.message):
            return
        self.status, self.message = status, message
        log.info("auth status: %s%s", status, f" ({message})" if message else "")
        for cb in list(self._listeners):
            try:
                cb()
            except Exception:  # noqa: BLE001 - a listener must never break auth
                log.exception("auth listener failed")

    def seconds_left(self, scope: str = COGNITIVE_SCOPE) -> float:
        if self.mode in ("key", "harbor"):
            return float("inf") if self._key() else 0.0
        tok = self._tokens.get(scope)
        return tok.left() if tok else 0.0

    # ------------------------------------------------------------------ key mode
    def _key(self) -> str:
        if self.mode == "harbor":
            root = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
            try:
                token = (root / "harbor/chatgpt.token").read_text(encoding="ascii").strip()
                return token if token.isprintable() and " " not in token else ""
            except (OSError, UnicodeError):
                return ""
        return os.environ.get(KEY_ENV, "").strip()

    def _check_key(self) -> str:
        key = self._key()
        if not key and self.mode == "harbor":
            self._set_status("error", "Check the Harbor chatgpt.token file")
            raise AuthError(self.message)
        if not key:
            self._set_status("error", f"Set {KEY_ENV} (azure.auth = \"key\")")
            raise AuthError(f"azure.auth is 'key' but {KEY_ENV} is not set")
        self._set_status("ok", "")
        return key

    # ------------------------------------------------------------------ entra mode
    def _lock(self, scope: str) -> asyncio.Lock:
        lock = self._locks.get(scope)
        if lock is None:
            lock = self._locks[scope] = asyncio.Lock()
        return lock

    async def _run_az(self, scope: str) -> _Token:
        t0 = time.monotonic()
        try:
            proc = await asyncio.create_subprocess_exec(
                self._az, "account", "get-access-token", "--scope", scope, "-o", "json",
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE)
        except FileNotFoundError:
            raise AuthError("Azure CLI (az) not found: install it or set azure.auth = \"key\"") from None
        except OSError as e:
            raise AuthError(f"cannot run az: {e.strerror or e}") from None
        try:
            out, err = await asyncio.wait_for(proc.communicate(), AZ_TIMEOUT_S)
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
            raise AuthError("az get-access-token timed out") from None
        except asyncio.CancelledError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            raise
        self.last_fetch_ms = (time.monotonic() - t0) * 1000.0
        if proc.returncode != 0:
            text = redact(err.decode(errors="replace")).strip()
            low = text.lower()
            if any(h in low for h in _RELOGIN_HINTS):
                raise _ReloginNeeded("Run az login")
            first = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
            raise AuthError(f"az get-access-token failed: {first[:200]}" if first
                            else f"az get-access-token failed (exit {proc.returncode})")
        try:
            return _parse_az_json(out.decode(errors="replace"))
        except (ValueError, KeyError, TypeError) as e:
            raise AuthError(f"unexpected az output ({type(e).__name__})") from None

    async def _fetch(self, scope: str) -> _Token:
        """Run az now; update cache and status. Raises AuthError."""
        old = self._tokens.get(scope)
        try:
            tok = await self._run_az(scope)
        except _ReloginNeeded as e:
            self._failures += 1
            self._relogin = True
            if old and old.left() > 0:
                # still usable for a while: warn, keep working until it really expires
                self._set_status("ok", f"Run az login (sign-in ends in {max(1, int(old.left() // 60))} min)")
            else:
                self._set_status("expired", str(e))
            raise AuthError(str(e)) from None
        except AuthError as e:
            self._failures += 1
            self._relogin = False
            if old and old.left() > 0:
                # still have a valid token: stay usable, keep retrying in the background
                log.warning("token refresh failed (token still valid for %.0f s): %s", old.left(), e)
                self._set_status("ok", "")
            else:
                self._set_status("error", str(e) if not old else f"Azure token expired; refresh failed: {e}")
            raise
        if old is None or tok.expires_on >= old.expires_on:
            self._tokens[scope] = tok
        self._failures = 0
        self._relogin = False
        log.debug("token for %s valid for %.0f s (az %.0f ms)", scope, tok.left(), self.last_fetch_ms or 0)
        self._set_status("ok", "")
        return self._tokens[scope]

    def _expired_now(self) -> None:
        """The cached default-scope token ran out without a successful refresh."""
        if self._relogin:
            self._set_status("expired", "Run az login")
        elif self.status == "ok":
            self._set_status("error", "Azure token expired; refresh failed")

    # ------------------------------------------------------------------ public API
    async def prime(self) -> None:
        """Fetch the default-scope credential now (startup). Raises AuthError on failure."""
        if self.mode in ("key", "harbor"):
            self._check_key()
            return
        async with self._lock(COGNITIVE_SCOPE):
            await self._fetch(COGNITIVE_SCOPE)

    async def get(self, scope: str = COGNITIVE_SCOPE) -> str:
        """Cached token for ``scope`` (the key in key mode). Shells out only when the cache is
        empty or nearly expired, i.e. never on the hot path once primed. Raises AuthError."""
        if self.mode in ("key", "harbor"):
            return self._check_key()
        tok = self._tokens.get(scope)
        if tok and tok.left() > MIN_VALID_S:
            return tok.value
        async with self._lock(scope):
            tok = self._tokens.get(scope)
            if tok and tok.left() > MIN_VALID_S:
                return tok.value
            try:
                return (await self._fetch(scope)).value
            except AuthError:
                if tok and tok.left() > 5:
                    return tok.value      # nearly expired but still accepted by the service
                raise

    def headers(self) -> dict[str, str]:
        """Auth header for the default scope; raises AuthError if not primed or expired."""
        if self.mode in ("key", "harbor"):
            if self.mode == "harbor":
                return {"Authorization": "Bearer " + self._check_key()}
            return {"api-key": self._check_key()}
        tok = self._tokens.get(COGNITIVE_SCOPE)
        if tok is None:
            raise AuthError(self.message if self.status != "ok" and self.message
                            else "Azure token not fetched yet")
        if tok.left() <= 0:
            self._expired_now()
            raise AuthError(self.message or "Azure token expired")
        return {"Authorization": "Bearer " + tok.value}

    def start_background_refresh(self) -> None:
        """Keep every cached scope fresh (renew ≥ REFRESH_MARGIN_S before expiry). Idempotent."""
        if self.mode in ("key", "harbor"):
            return
        if self._refresh_task and not self._refresh_task.done():
            return
        self._refresh_task = asyncio.get_running_loop().create_task(
            self._refresh_loop(), name="murmur-token-refresh")

    async def close(self) -> None:
        task, self._refresh_task = self._refresh_task, None
        if task:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

    # ------------------------------------------------------------------ refresh loop
    def _next_delay(self) -> float:
        if self._failures:
            delay = min(RETRY_MAX_S, RETRY_MIN_S * (2 ** (self._failures - 1)))
        elif not self._tokens:
            delay = RETRY_MIN_S
        else:
            due = min(t.expires_on - REFRESH_MARGIN_S for t in self._tokens.values()) - time.time()
            # inside the margin az may still hand out its cached token: poll until it renews
            delay = POLL_S if due <= 0 else min(due, 3600.0)
        # wake up right at expiry too, so the status flips even if nobody asks for a token
        valid = [t.left() for t in self._tokens.values() if t.left() > 0]
        if valid:
            delay = min(delay, min(valid) + 1.0)
        return max(1.0, delay)

    async def _refresh_loop(self) -> None:
        while True:
            delay = self._next_delay()
            await asyncio.sleep(delay)
            default = self._tokens.get(COGNITIVE_SCOPE)
            if default is not None and default.left() <= 0:
                self._expired_now()
            scopes = list(self._tokens) or [COGNITIVE_SCOPE]
            for scope in scopes:
                tok = self._tokens.get(scope)
                if tok and tok.left() > REFRESH_MARGIN_S and not self._failures:
                    continue
                try:
                    async with self._lock(scope):
                        before = tok.expires_on if tok else 0.0
                        new = await self._fetch(scope)
                    if new.expires_on <= before:
                        log.debug("az returned its cached token (%.0f s left); polling", new.left())
                except AuthError as e:
                    log.warning("background token refresh failed: %s", e)
                except Exception:  # noqa: BLE001 - never let the loop die
                    log.exception("background token refresh crashed")
                    self._failures += 1


class _ReloginNeeded(AuthError):
    pass
