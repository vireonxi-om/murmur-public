"""TokenProvider against a fake ``az`` executable (no real credentials involved)."""
import asyncio
import stat
import sys
import time

import pytest

from murmur import auth as auth_mod
from murmur.auth import COGNITIVE_SCOPE, AuthError, TokenProvider, redact
from murmur.config import AzureConfig

FAKE_AZ = r'''#!PYTHON
import json, os, sys, time
d = os.environ["FAKE_AZ_DIR"]
mode = open(os.path.join(d, "mode")).read().strip()
cnt_path = os.path.join(d, "count")
n = int(open(cnt_path).read()) + 1 if os.path.exists(cnt_path) else 1
open(cnt_path, "w").write(str(n))
args = sys.argv[1:]
assert args[:2] == ["account", "get-access-token"] and "--scope" in args and args[-2:] == ["-o", "json"], args
scope = args[args.index("--scope") + 1]
open(os.path.join(d, "scopes"), "a").write(scope + "\n")
if mode == "relogin":
    sys.stderr.write("ERROR: AADSTS700082: The refresh token has expired due to inactivity. Please run 'az login' to setup account.\n")
    sys.exit(1)
if mode == "fail":
    sys.stderr.write("ERROR: network unreachable while talking to login.microsoftonline.com Bearer eyJabcdefghijklmnopqrstu.abcdefghijklmnopqrstuv.xyz\n")
    sys.exit(1)
if mode == "garbage":
    print("not json"); sys.exit(0)
if mode == "slow":
    time.sleep(5)
exp_in = float(open(os.path.join(d, "expires_in")).read()) if os.path.exists(os.path.join(d, "expires_in")) else 3600
print(json.dumps({"accessToken": f"tok-{n}-SECRET", "expiresOn": "2099-01-01 00:00:00.000000",
                  "expires_on": int(time.time() + exp_in), "tokenType": "Bearer", "subscription": "x", "tenant": "y"}))
'''


@pytest.fixture
def az(tmp_path, monkeypatch):
    d = tmp_path / "az"
    d.mkdir()
    script = d / "az"
    script.write_text(FAKE_AZ.replace("PYTHON", sys.executable))
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("FAKE_AZ_DIR", str(d))

    class Ctl:
        path = str(script)

        def mode(self, m):
            (d / "mode").write_text(m)

        def expires_in(self, s):
            (d / "expires_in").write_text(str(s))

        @property
        def count(self):
            p = d / "count"
            return int(p.read_text()) if p.exists() else 0

        @property
        def scopes(self):
            p = d / "scopes"
            return p.read_text().split() if p.exists() else []

    c = Ctl()
    c.mode("ok")
    return c


async def test_prime_caches_and_headers(az):
    tp = TokenProvider(AzureConfig(), az=az.path)
    changes = []
    tp.add_listener(lambda: changes.append((tp.status, tp.message)))
    await tp.prime()
    assert tp.status == "ok" and tp.message == ""
    assert changes == [("ok", "")]
    assert tp.headers() == {"Authorization": "Bearer tok-1-SECRET"}
    assert await tp.get() == "tok-1-SECRET"
    assert az.count == 1                       # hot path never shells out once primed
    assert az.scopes == [COGNITIVE_SCOPE]
    assert 3500 < tp.seconds_left() <= 3600
    assert "SECRET" not in repr(tp) and "tok-" not in repr(tp)
    other = await tp.get("https://ai.azure.com/.default")
    assert other == "tok-2-SECRET" and az.count == 2
    await tp.close()


async def test_relogin_needed(az):
    az.mode("relogin")
    tp = TokenProvider(AzureConfig(), az=az.path)
    with pytest.raises(AuthError) as ei:
        await tp.prime()
    assert tp.status == "expired" and tp.message == "Run az login"
    assert "Run az login" in str(ei.value)
    with pytest.raises(AuthError):
        tp.headers()


async def test_failure_message_is_scrubbed(az):
    az.mode("fail")
    tp = TokenProvider(AzureConfig(), az=az.path)
    with pytest.raises(AuthError) as ei:
        await tp.prime()
    assert tp.status == "error"
    assert "eyJ" not in str(ei.value) and "eyJ" not in tp.message
    assert "network unreachable" in tp.message


async def test_garbage_output_and_missing_az(az):
    az.mode("garbage")
    tp = TokenProvider(AzureConfig(), az=az.path)
    with pytest.raises(AuthError):
        await tp.prime()
    assert tp.status == "error"
    tp2 = TokenProvider(AzureConfig(), az="/nonexistent/bin/az")
    with pytest.raises(AuthError):
        await tp2.prime()
    assert tp2.status == "error" and "not found" in tp2.message


async def test_refresh_failure_keeps_valid_token(az):
    tp = TokenProvider(AzureConfig(), az=az.path)
    await tp.prime()
    az.mode("fail")
    tp._tokens[COGNITIVE_SCOPE].expires_on = time.time() + 30   # nearly expired -> inline refresh
    tok = await tp.get()                                         # refresh fails, old token still valid
    assert tok == "tok-1-SECRET" and tp.status == "ok"
    az.mode("relogin")
    tok = await tp.get()
    assert tok == "tok-1-SECRET"
    assert tp.status == "ok" and "az login" in tp.message        # warn while still usable
    tp._tokens[COGNITIVE_SCOPE].expires_on = time.time() - 1
    with pytest.raises(AuthError):
        tp.headers()
    assert tp.status == "expired" and tp.message == "Run az login"


async def test_background_refresh_renews_before_expiry(az, monkeypatch):
    monkeypatch.setattr(auth_mod, "REFRESH_MARGIN_S", 1.0)
    monkeypatch.setattr(auth_mod, "POLL_S", 0.2)
    az.expires_in(2.2)
    tp = TokenProvider(AzureConfig(), az=az.path)
    await tp.prime()
    first = tp.headers()["Authorization"]
    tp.start_background_refresh()
    tp.start_background_refresh()                                # idempotent
    await asyncio.sleep(1.8)
    assert az.count >= 2
    assert tp.headers()["Authorization"] != first and tp.status == "ok"
    # sign-in revoked: the status flips once the token really runs out
    az.mode("relogin")
    deadline = time.time() + 6
    while tp.status == "ok" and time.time() < deadline:
        await asyncio.sleep(0.1)
    assert tp.status == "expired" and tp.message == "Run az login"
    await tp.close()


async def test_concurrent_gets_share_one_az_call(az):
    tp = TokenProvider(AzureConfig(), az=az.path)
    toks = await asyncio.gather(*(tp.get() for _ in range(5)))
    assert set(toks) == {"tok-1-SECRET"} and az.count == 1


async def test_key_mode(monkeypatch):
    monkeypatch.delenv("MURMUR_AZURE_KEY", raising=False)
    tp = TokenProvider(AzureConfig(auth="key"))
    with pytest.raises(AuthError):
        await tp.prime()
    assert tp.status == "error" and "MURMUR_AZURE_KEY" in tp.message
    monkeypatch.setenv("MURMUR_AZURE_KEY", "k" * 32)
    await tp.prime()
    assert tp.status == "ok" and tp.headers() == {"api-key": "k" * 32}
    assert await tp.get() == "k" * 32
    assert "kkkk" not in repr(tp)
    tp.start_background_refresh()     # no-op in key mode
    await tp.close()


def test_redact():
    jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    s = redact(f'Authorization: Bearer {jwt} and {{"accessToken": "abc.def", "api-key": "0123456789abcdef0123456789abcdef"}}')
    assert "eyJ" not in s and "abc.def" not in s and "0123456789abcdef0123456789abcdef" not in s
    assert "<redacted>" in s


def test_status_is_checking_before_the_first_fetch():
    """E2E-4: a fresh provider reports "checking" (not "error") until the first fetch finished, so
    the UI does not flash "Azure sign-in failed" at every daemon start."""
    from murmur.auth import TokenProvider
    from murmur.config import AzureConfig
    tp = TokenProvider(AzureConfig())
    assert tp.status == "checking" and "Checking" in tp.message
