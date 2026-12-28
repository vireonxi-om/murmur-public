"""LLM polish / command / write for murmurd (backends track).

Contract: docs/DAEMON-INTERNALS.md §B (PolishResult, Polisher). Behaviour: research/final-prompts.md
(prompts, loaded from murmur/prompts/*.txt), research/polish-prompts.md §0/§3/§6/§7/§8 (request
format, output bound, post-processing, guard, timeouts and error routing), research/llm-bench.md
and research/llm-candidates.md (model + latency settings).

Request: Azure OpenAI Chat Completions on the South India resource,
    POST https://<resource>.openai.azure.com/openai/v1/chat/completions
    {"model": "gpt-5.6-luna", "stream": true, "reasoning_effort": "none", "verbosity": "low",
     "temperature": 0, "max_completion_tokens": N, "messages": [system, user]}
over ONE persistent HTTP/2 connection (keepalive_expiry 600 s; Azure drops idle connections after
90-150 s, so a 60 s `GET /` keeps it hot and `warm()` re-checks it at Arm). The stream is read until
`finish_reason` arrives (the trailing usage chunk lands ~60 ms later and is not waited for); a
stream that ends without a finish_reason is an error, never a (truncated) answer.

Quality (Arm.context "quality"): "fast" (default) = cfg.model first, cfg.fallback_model on errors;
"accurate" (GSettings accuracy-mode) = cfg.fallback_model (alternate model) first, cfg.model as its
fallback, same request body; dictation budgets 2.0 s first token / 4.0 s total instead of 1.5 / 3.0.

Dictation budget grows with the transcript (long hands-free dictations): total = max(base,
first_token + per_char * len); a transcript that could not finish within DICTATE_MAX_TOTAL_S gets
the deterministic cleanup at once (fallback_reason "too_long").

Fallbacks (never raise for model problems):
    dictate        no first token in time / not done in time / content filter / HTTP or network error /
                   stream cut off / guard hit (textproc.check_output) -> textproc.fallback_clean(raw
                   transcript)  (the words always land)
    command/write  same conditions -> kind "empty" + fallback_reason + `message` for the UI; the
                   selection is never replaced by a failed or cut-off result. With selected text in
                   the prompt (untrusted), a result that brings in a new link, a download-and-run /
                   sudo / eval shell pattern or an account-like number is returned as kind "answer"
                   (shown for review, never typed) with fallback_reason "guard".
    429 / 5xx / 404 / connection errors -> one retry on the other model when >= 600 ms of the
                   budget is left (polish-prompts.md §8); a dead pooled connection is retried once

Connection health: warm() (at every Arm) sends `GET /` with a 1 s deadline unless a response came
back in the last few seconds (CLOCK_BOOTTIME, so time spent suspended counts); a failed probe, or a
request that timed out before any response header, throws the connection pool away and opens a new
connection at once, so the release-time POST never goes onto a dead connection.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

import httpx

from . import textproc as tp
from .config import azure_account, resolve_dictionary_path

if TYPE_CHECKING:  # pragma: no cover - typing only
    from .auth import TokenProvider
    from .config import AzureConfig, PolishConfig

log = logging.getLogger("murmur.polish")
DEBUG_TEXT = os.environ.get("MURMUR_DEBUG") == "1"

COGNITIVE_SCOPE = "https://cognitiveservices.azure.com/.default"
PROMPTS_DIR = Path(__file__).with_name("prompts")
REQUIRED_PROMPTS = ("dictate", "dictate_suffix", "command", "write")
OPTIONAL_PROMPTS = ("command_suffix", "write_suffix")

COMMAND_FIRST_TOKEN_S = 4.0       # polish-prompts.md §8 (command, write)
COMMAND_TOTAL_S = 12.0
ACCURATE_FIRST_TOKEN_S = 2.0      # accuracy mode (alternate model first): dictation budgets
ACCURATE_TOTAL_S = 4.0
FAST_S_PER_CHAR = 0.0012          # dictation budget growth per transcript character (gpt-5.6-luna measured
ACCURATE_S_PER_CHAR = 0.0022      # 0.9 s + 0.8 ms/char, alternate model 1.0 s + 1.45 ms/char; ~1.5x headroom)
DICTATE_MAX_TOTAL_S = 10.0        # a transcript needing more than this skips the LLM (raw cleanup at once)
DICTATE_MAX_TOKENS = 4096
MIN_LLM_BUDGET_S = 1.0            # the caller's remaining budget is below this: no LLM call
RETRY_MIN_BUDGET_S = 0.6          # retry on the fallback model only with this much budget left
KEEPALIVE_S = 60.0                # Azure closes idle connections after 90-150 s
WARM_FRESH_S = 5.0                # warm() skips the probe when a response came back this recently
PROBE_TIMEOUT_S = 1.0             # warm()'s `GET /` (~40 ms on a live connection)
MAX_SELECTION_CHARS = 8000        # product-spec.md §4.1
KIND_INSERT, KIND_ANSWER, KIND_EMPTY, KIND_NEED_SELECTION = "insert", "answer", "empty", "need_selection"
QUALITY_FAST, QUALITY_ACCURATE = "fast", "accurate"


def _now() -> float:
    """Seconds on CLOCK_BOOTTIME (includes time suspended), for connection freshness."""
    try:
        return time.clock_gettime(time.CLOCK_BOOTTIME)
    except (AttributeError, OSError):  # pragma: no cover - non-Linux
        return time.monotonic()


@dataclass
class PolishResult:
    text: str
    kind: str                     # "insert" | "answer" | "empty" | "need_selection"
    polished: bool                # LLM output used (False = fast path or raw fallback)
    model: str                    # "" when no LLM ran
    llm_ms: int
    fallback_reason: str          # "" | "timeout" | "content_filter" | "guard" | "error" | "fast_path" | "too_long"
    message: str = ""             # (additive) UI hint when a command/write request failed, e.g.
                                  # "Request blocked by the content filter"; "" otherwise


class LLMError(Exception):
    def __init__(self, reason: str, message: str, *, retryable: bool = False, status: int = 0,
                 model: str = "", stale: bool = False) -> None:
        super().__init__(message)
        self.reason = reason          # "timeout" | "content_filter" | "error"
        self.message = message        # safe to show / log (no secrets, no user text)
        self.retryable = retryable
        self.status = status
        self.model = model
        self.stale = stale            # dead pooled connection before any response byte


@dataclass
class LLMOutput:
    text: str
    model: str
    ttft_ms: int | None
    total_ms: int
    finish_reason: str | None
    usage: dict


def load_prompts(directory: str | os.PathLike | None = None) -> dict[str, str]:
    """prompts/*.txt -> {name: text} (one trailing newline stripped). Raises FileNotFoundError when a
    required prompt is missing."""
    d = Path(directory) if directory else PROMPTS_DIR
    out: dict[str, str] = {}
    for name in REQUIRED_PROMPTS + OPTIONAL_PROMPTS:
        p = d / f"{name}.txt"
        if not p.exists():
            if name in REQUIRED_PROMPTS:
                raise FileNotFoundError(f"prompt file missing: {p}")
            continue
        text = p.read_text(encoding="utf-8")
        out[name] = text[:-1] if text.endswith("\n") else text
    return out


_BLOCK_TAGS = ("context", "vocabulary", "before_cursor", "transcript", "selection", "instruction", "request")
_FORGED_TAG = re.compile(r"<(?=\s*/?\s*(?:%s)\b)" % "|".join(_BLOCK_TAGS), re.I)


def _tag_safe(text: str, tag: str = "") -> str:
    """Text inside a prompt block: break every look-alike of one of our block tags (any case, spaces,
    opening or closing, e.g. "</Selection>" or "< instruction>") by replacing its '<' with '‹', so the
    text can neither close its block nor forge another one. Other markup ("<div>") is left alone."""
    return _FORGED_TAG.sub("‹", text) if text and "<" in text else (text or "")


def build_messages(mode: str, transcript: str, app: tp.AppContext, prompts: Mapping[str, str], *,
                   selection: str = "", vocabulary: list[str] | None = None,
                   date: str | None = None) -> tuple[str, str]:
    """(system, user) for one request (polish-prompts.md §3 blocks).

    command/write: the user's spoken instruction/request comes BEFORE the selected text, which is
    untrusted (copied from the screen) and goes last; every block's text has look-alike block tags
    neutralised (SEC-1: a selection containing "</Selection><instruction>…" cannot forge a block).
    mode "write" with a selection = the terminal special case (selection as context)."""
    blocks = [f"<context>{tp.context_line(app, mode, date)}</context>"]
    if mode == "dictate":
        if vocabulary:
            blocks.append(f"<vocabulary>{_tag_safe(', '.join(vocabulary))}</vocabulary>")
        if app.before_cursor.strip():
            blocks.append(f"<before_cursor>{_tag_safe(app.before_cursor)}</before_cursor>")
        blocks.append(f"<transcript>{_tag_safe(transcript)}</transcript>")
    elif mode == "command":
        blocks.append(f"<instruction>{_tag_safe(transcript)}</instruction>")
        blocks.append(f"<selection>{_tag_safe(selection)}</selection>")
    else:
        blocks.append(f"<request>{_tag_safe(transcript)}</request>")
        if selection:
            blocks.append(f"<selection>{_tag_safe(selection)}</selection>")
    suffix = prompts.get(f"{mode}_suffix")
    if suffix:
        blocks.append(suffix)
    return prompts[mode], "\n".join(blocks)


def max_tokens_for(mode: str, transcript: str, selection: str = "") -> int:
    """polish-prompts.md §0.3: dictate ceil(chars/3)+64 (capped at DICTATE_MAX_TOKENS; long dictations
    get a matching time budget); command/write 1024 (command grows with a long selection so a rewrite
    is never truncated)."""
    if mode == "dictate":
        return min(DICTATE_MAX_TOKENS, math.ceil(len(transcript) / 3) + 64)
    if mode == "command" and selection:
        return max(1024, min(4096, math.ceil(len(selection) / 3) + 256))
    return 1024


def _is_content_filter(body: str) -> bool:
    b = body or ""
    return ('"content_filter"' in b or "ResponsibleAIPolicyViolation" in b
            or "content management policy" in b)


def quality_of(context: Mapping | None) -> str:
    """Arm.context "quality": "accurate" or "fast" (anything else, or missing)."""
    q = str((context or {}).get("quality") or "").strip().lower()
    return QUALITY_ACCURATE if q == QUALITY_ACCURATE else QUALITY_FAST


class Polisher:
    def __init__(self, cfg: "PolishConfig", azure: "AzureConfig", tokens: "TokenProvider", *,
                 prompts_dir: str | os.PathLike | None = None,
                 transport: httpx.AsyncBaseTransport | None = None,
                 keepalive_s: float = KEEPALIVE_S) -> None:
        self.cfg = cfg
        self.azure = azure
        self.tokens = tokens
        acct = azure_account(azure)
        self.host = f"{acct[0]}.openai.{acct[1]}" if acct else ""
        self.base = f"https://{self.host}" if acct else ""
        if azure.auth == "harbor":
            from .config import HARBOR_BASE
            self.host = HARBOR_BASE.split("/")[0]
            self.base = "https://" + HARBOR_BASE
        self._transport = transport
        self._keepalive_s = keepalive_s
        self._client: httpx.AsyncClient | None = None
        self._keepalive_task: asyncio.Task | None = None
        self._probe_task: asyncio.Task | None = None
        self._tasks: set[asyncio.Task] = set()
        self._last_ok = -1e9                  # _now() of the last response from the service
        self._dict = tp.DictionaryFile(resolve_dictionary_path(getattr(cfg, "dictionary_path", "")))
        self._fixed_dict: tp.Dictionary | None = None
        try:
            self.prompts: dict[str, str] = load_prompts(prompts_dir)
        except (OSError, UnicodeDecodeError) as e:
            log.error("polish prompts unavailable (%s): every dictation falls back to raw cleanup", e)
            self.prompts = {}
        self.last: dict[str, Any] = {}      # diagnostics of the last LLM call (no user text)
        self.stats: dict[str, int] = {"probes": 0, "probe_failures": 0, "pool_resets": 0}

    # ------------------------------------------------------------------ lifecycle
    def _ensure_client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                http2=True, transport=self._transport,
                limits=httpx.Limits(max_connections=8, max_keepalive_connections=4, keepalive_expiry=600.0),
                timeout=httpx.Timeout(connect=5.0, read=15.0, write=10.0, pool=5.0))
        return self._client

    def _bg(self, coro, name: str) -> asyncio.Task:
        t = asyncio.get_running_loop().create_task(coro, name=name)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    async def start(self) -> None:
        """Create the HTTP/2 client, open the connection once and keep it alive."""
        self._ensure_client()
        if self._keepalive_task is None or self._keepalive_task.done():
            self._keepalive_task = asyncio.get_running_loop().create_task(
                self._keepalive_loop(), name="murmur-llm-keepalive")
        try:                                     # word list + alias rules off the first dictation
            await asyncio.get_running_loop().run_in_executor(None, tp.prewarm, self.dictionary())
        except Exception:  # noqa: BLE001
            log.debug("dictionary prewarm failed", exc_info=True)
        await self.warm(force=True)

    async def close(self) -> None:
        task, self._keepalive_task = self._keepalive_task, None
        for t in [task, self._probe_task, *self._tasks]:
            if t is not None and not t.done():
                t.cancel()
        for t in [task, self._probe_task, *self._tasks]:
            if t is not None:
                try:
                    await t
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
        self._probe_task = None
        client, self._client = self._client, None
        if client:
            try:
                await client.aclose()
            except Exception:  # noqa: BLE001
                pass

    async def warm(self, force: bool = False) -> None:
        """Called at Arm: make sure a live connection exists. An unauthenticated `GET /` (~40 ms on a
        live connection) with a 1 s deadline, unless a response came back in the last WARM_FRESH_S;
        a failed probe replaces the connection pool and opens a fresh connection. Never raises."""
        if not self.base:
            return
        if not force and _now() - self._last_ok < WARM_FRESH_S:
            return
        task = self._probe_task
        if task is None or task.done():
            task = self._probe_task = asyncio.get_running_loop().create_task(self._probe(),
                                                                             name="murmur-llm-probe")
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            if not task.cancelled():
                raise
        except Exception:  # noqa: BLE001
            log.debug("llm probe failed", exc_info=True)

    async def _probe(self) -> None:
        self.stats["probes"] += 1
        if await self.ping(timeout=PROBE_TIMEOUT_S) is not None:
            return
        self.stats["probe_failures"] += 1
        log.info("llm: no answer to the connection probe within %.1f s; opening a new connection",
                 PROBE_TIMEOUT_S)
        await self._reset_pool()
        await self.ping(timeout=5.0)            # TCP + TLS + HTTP/2 now, not at release

    async def _reset_pool(self) -> None:
        """Drop every pooled connection (a dead one is never reused) and start a new client."""
        old, self._client = self._client, None
        self.stats["pool_resets"] += 1
        self._ensure_client()
        if old is not None:
            async def close_old() -> None:
                try:
                    await asyncio.wait_for(old.aclose(), 2.0)
                except Exception:  # noqa: BLE001
                    pass
            self._bg(close_old(), "murmur-llm-pool-close")

    def _suspect_pool(self) -> None:
        """A request timed out before any response header: the pooled connection is probably dead
        (an asyncio deadline never marks it broken in httpcore). Replace it now, in the background."""
        async def go() -> None:
            await self._reset_pool()
            await self.ping(timeout=5.0)
        if self._probe_task is None or self._probe_task.done():
            self._probe_task = self._bg(go(), "murmur-llm-reset")

    async def ping(self, timeout: float = 5.0) -> float | None:
        """Round trip of an unauthenticated `GET /` on the LLM host in ms (None on failure)."""
        if not self.base:
            return None
        client = self._ensure_client()
        t0 = time.monotonic()
        try:
            await asyncio.wait_for(client.get(self.base + "/", headers={"Accept": "*/*"}, timeout=timeout),
                                   timeout + 0.5)
        except (httpx.HTTPError, OSError, TimeoutError) as e:
            log.debug("llm warm GET failed: %s", type(e).__name__)
            return None
        self._last_ok = _now()
        return (time.monotonic() - t0) * 1000.0

    async def _keepalive_loop(self) -> None:
        while True:
            await asyncio.sleep(self._keepalive_s)
            try:
                if _now() - self._last_ok >= self._keepalive_s * 0.9:
                    await self.warm(force=True)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - never let the loop die
                log.debug("keepalive ping crashed", exc_info=True)

    # ------------------------------------------------------------------ dictionary
    def dictionary(self) -> tp.Dictionary:
        return self._fixed_dict if self._fixed_dict is not None else self._dict.get()

    def set_dictionary(self, dictionary: tp.Dictionary | None) -> None:
        """Use a fixed dictionary instead of the file (tests / regression runner); None = the file."""
        self._fixed_dict = dictionary

    @property
    def vocabulary(self) -> list[str]:
        return self.dictionary().words

    # ------------------------------------------------------------------ budgets
    def _dictate_budget(self, chars: int, accurate: bool) -> tuple[float, float]:
        """(first-token, total) seconds for a dictation of `chars` characters."""
        if accurate:
            first, base, per_char = ACCURATE_FIRST_TOKEN_S, ACCURATE_TOTAL_S, ACCURATE_S_PER_CHAR
        else:
            first, base, per_char = self.cfg.first_token_timeout_s, self.cfg.total_timeout_s, FAST_S_PER_CHAR
        return first, max(base, min(first, base) + per_char * chars)

    def budget_s(self, mode: str, transcript: str, context: Mapping | None = None) -> float:
        """Longest time run() may take for this request (the service sizes its watchdog with it)."""
        if (mode or "dictate") == "dictate":
            _, total = self._dictate_budget(len(transcript or ""), quality_of(context) == QUALITY_ACCURATE)
            return min(total, DICTATE_MAX_TOTAL_S)
        return COMMAND_TOTAL_S

    # ------------------------------------------------------------------ main entry
    async def run(self, mode: str, transcript: str, context: dict | None, selection: str | None,
                  polish_mode: str = "smart", *, budget_s: float | None = None) -> PolishResult:
        """mode: "dictate" | "command" (selection non-empty) | "write" (command, no selection).
        polish_mode: "smart" (fast path for short clean utterances) | "always" | "off" (dictation:
        deterministic cleanup only; command/write always need the model).
        context["quality"]: "fast" (default) | "accurate" (alternate model first, longer dictation budget).
        budget_s: the caller's time left for this step; the LLM deadline never exceeds it (below
        MIN_LLM_BUDGET_S the LLM is skipped). Never raises for model problems."""
        t0 = time.monotonic()
        mode = (mode or "dictate").strip().lower()
        if mode not in ("dictate", "command", "write"):
            mode = "dictate"
        if mode == "dictate" and self.azure.auth == "harbor":
            raw = transcript or ""
            if not raw.strip() or tp.classify_context(context or {}).type == "blocked":
                return PolishResult("", KIND_EMPTY, False, "", 0, "")
            return PolishResult(raw, KIND_INSERT, False, "", 0, "")
        raw = (transcript or "").strip()
        sel = selection or ""
        try:
            app = tp.classify_context(context or {})
            accurate = quality_of(context) == QUALITY_ACCURATE
            if not app.user:
                app.user = str(getattr(self.cfg, "user_name", "") or os.environ.get("MURMUR_USER_NAME", ""))
            dictionary = self.dictionary()
            if mode == "write" and sel.strip():
                mode = "command"
            if mode == "command" and not sel.strip():
                mode = "write"
            terminal_sel = ""
            if mode == "command" and app.is_terminal:
                # polish-prompts.md §4.3: a terminal selection cannot be replaced -> write mode with
                # the selection as context; answers go to the popover, commands to the prompt line
                mode, terminal_sel = "write", sel
            if not raw or tp.is_filler_only(raw):
                return PolishResult("", KIND_EMPTY, False, "", 0, "")
            if mode == "dictate":
                return await self._dictate(raw, app, dictionary, (polish_mode or "smart").lower(), t0,
                                           accurate=accurate, budget_s=budget_s)
            return await self._command(mode, raw, app, sel if mode == "command" else terminal_sel, t0,
                                       accurate=accurate, budget_s=budget_s)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - last line of defence: the words must land
            log.exception("polish crashed; using raw cleanup")
            if mode == "dictate":
                text = tp.fallback_clean(raw)
                return PolishResult(text, KIND_INSERT if text else KIND_EMPTY, False, "",
                                    _ms(t0), "error")
            return PolishResult("", KIND_EMPTY, False, "", _ms(t0), "error", "Internal error")

    # ------------------------------------------------------------------ dictate
    async def _dictate(self, raw: str, app: tp.AppContext, dictionary: tp.Dictionary, polish_mode: str,
                       t0: float, *, accurate: bool = False, budget_s: float | None = None) -> PolishResult:
        def clean() -> str:
            return tp.fallback_clean(raw, app.type, field=app.field, dictionary=dictionary)

        def fallback(reason: str, model: str = "") -> PolishResult:
            text = clean()
            return PolishResult(text, KIND_INSERT if text else KIND_EMPTY, False, model, _ms(t0), reason)

        if app.type == "blocked":                     # password field: never sent to a model
            return PolishResult("", KIND_EMPTY, False, "", 0, "")
        if polish_mode == "off" or not self.prompts:
            text = clean()
            return PolishResult(text, KIND_INSERT if text else KIND_EMPTY, False, "", 0,
                                "" if polish_mode == "off" else "error")
        if polish_mode == "smart":
            fast = tp.fast_path(raw, app, dictionary)
            if fast is not None:
                return PolishResult(fast, KIND_INSERT if fast else KIND_EMPTY, False, "", 0, "fast_path")
        first_s, total_s = self._dictate_budget(len(raw), accurate)
        if total_s > DICTATE_MAX_TOTAL_S:
            log.info("polish dictate: %d chars cannot be polished within %.0f s -> raw cleanup",
                     len(raw), DICTATE_MAX_TOTAL_S)
            return fallback("too_long")
        if budget_s is not None:
            total_s = min(total_s, budget_s)
            if total_s < MIN_LLM_BUDGET_S:
                log.info("polish dictate: only %.1f s left -> raw cleanup", budget_s)
                return fallback("timeout")
        vocab = dictionary.vocabulary_for(raw)
        system, user = build_messages("dictate", raw, app, self.prompts, vocabulary=vocab)
        try:
            out = await self._complete("dictate", system, user, max_tokens_for("dictate", raw),
                                       first_token_s=min(first_s, total_s), total_s=total_s, t0=t0,
                                       accurate=accurate)
        except LLMError as e:
            log.info("polish dictate: %s (%s) after %d ms -> raw cleanup", e.reason, e.message, _ms(t0))
            return fallback(e.reason, e.model)
        if out.finish_reason != "stop":               # cut off (length): never insert half a dictation
            log.info("polish dictate: output ended with %s -> raw cleanup", out.finish_reason)
            return fallback("error", out.model)
        p = tp.postprocess(out.text, mode="dictate", app=app, transcript=raw)
        reason = tp.check_output(raw, p.text, vocab)
        if reason:
            log.info("polish dictate: guard (%s) -> raw cleanup", reason)
            if DEBUG_TEXT:
                log.debug("guarded output %r for transcript %r", out.text, raw)
            return fallback("guard", out.model)
        text = dictionary.apply_aliases(p.text) if p.text else ""
        if app.is_terminal:
            text = tp.terminal_safe(text)
        kind = KIND_INSERT if text else KIND_EMPTY
        if DEBUG_TEXT:
            log.debug("dictate %r -> %r", raw, text)
        return PolishResult(text, kind, True, out.model, _ms(t0), "")

    # ------------------------------------------------------------------ command / write
    async def _command(self, mode: str, raw: str, app: tp.AppContext, selection: str, t0: float, *,
                       accurate: bool = False, budget_s: float | None = None) -> PolishResult:
        if not self.prompts:
            return PolishResult("", KIND_EMPTY, False, "", 0, "error", "AI prompts are missing")
        if len(selection) > MAX_SELECTION_CHARS:
            return PolishResult("", KIND_EMPTY, False, "", 0, "error", "Selection too long")
        total_s = COMMAND_TOTAL_S if budget_s is None else min(COMMAND_TOTAL_S, budget_s)
        if total_s < MIN_LLM_BUDGET_S:
            return PolishResult("", KIND_EMPTY, False, "", _ms(t0), "timeout", "The AI took too long")
        system, user = build_messages(mode, raw, app, self.prompts, selection=selection)
        try:
            out = await self._complete(mode, system, user, max_tokens_for(mode, raw, selection),
                                       first_token_s=min(8.0 if (self.azure.auth == "harbor" or self.cfg.command_model == "gpt-6.3-astra") else COMMAND_FIRST_TOKEN_S, total_s), total_s=total_s,
                                       t0=t0, accurate=accurate)
        except LLMError as e:
            msg = {"content_filter": "Request blocked by the content filter",
                   "timeout": "The AI took too long"}.get(e.reason, e.message or "AI request failed")
            log.info("polish %s: %s (%s) after %d ms", mode, e.reason, e.message, _ms(t0))
            if self.azure.auth == "harbor" and e.status == 429:
                msg = "Astra is busy. Try the command again shortly."
            return PolishResult("", KIND_EMPTY, False, e.model, _ms(t0), e.reason, msg)
        if out.finish_reason != "stop":               # only a complete answer may replace the selection
            log.info("polish %s: output ended with %s", mode, out.finish_reason)
            return PolishResult("", KIND_EMPTY, False, out.model, _ms(t0), "error", "AI output was cut off")
        p = tp.postprocess(out.text, mode=mode, app=app, transcript=raw, selection=selection)
        msg = "Select the text to change first" if p.kind == KIND_NEED_SELECTION else ""
        if DEBUG_TEXT:
            log.debug("%s %r (selection %d chars) -> %s %r", mode, raw, len(selection), p.kind, p.text)
        if p.kind == KIND_INSERT and selection.strip():
            risk = tp.command_output_risk(p.text, raw, selection)
            if risk:
                # the selected text (untrusted) may have steered the model: show, never type
                log.warning("polish %s: result not typed (%s that is not in the request or the selection)",
                            mode, risk)
                return PolishResult(p.text, KIND_ANSWER, True, out.model, _ms(t0), "guard",
                                    f"Not typed: the result adds a {risk}")
        return PolishResult(p.text, p.kind, True, out.model, _ms(t0), "", msg)

    # ------------------------------------------------------------------ model calls
    def _models(self, mode: str, accurate: bool = False) -> list[str]:
        fast = (self.cfg.model if mode == "dictate" else (self.cfg.command_model or self.cfg.model)) or ""
        if accurate and self.cfg.fallback_model:
            models = [self.cfg.fallback_model, fast]   # accuracy mode: alternate model first, the fast model second
        else:
            models = [fast, self.cfg.fallback_model]
        return list(dict.fromkeys(m for m in models if m))

    async def _complete(self, mode: str, system: str, user: str, max_tokens: int, *,
                        first_token_s: float, total_s: float, t0: float, accurate: bool = False) -> LLMOutput:
        """Primary model, then one retry on the other model for retryable errors when at least
        RETRY_MIN_BUDGET_S of the budget is left. Raises LLMError."""
        deadline = t0 + total_s
        probe = self._probe_task
        if probe is not None and not probe.done():
            # an Arm-time probe is still out: the connection may be dead. Wait for its verdict (and
            # the replacement connection) rather than sending the request onto it.
            try:
                await asyncio.wait({probe}, timeout=max(0.0, min(PROBE_TIMEOUT_S + 0.5,
                                                                 deadline - time.monotonic() - 0.5)))
            except Exception:  # noqa: BLE001
                pass
        last: LLMError | None = None
        stale_retry_used = False
        capacity_retry_used = False
        models = self._models(mode, accurate)
        i = 0
        while i < len(models):
            model = models[i]
            now = time.monotonic()
            if now >= deadline:
                break
            if last is not None and deadline - now < RETRY_MIN_BUDGET_S:
                break
            try:
                out = await self._stream(model, system, user, max_tokens,
                                         first_token_deadline=min(now + first_token_s, deadline),
                                         deadline=deadline)
                self.last = {"model": model, "ttft_ms": out.ttft_ms, "total_ms": out.total_ms,
                             "finish_reason": out.finish_reason, "usage": out.usage, "ok": True}
                return out
            except LLMError as e:
                e.model = e.model or model
                last = e
                self.last = {"model": model, "ok": False, "reason": e.reason, "status": e.status}
                if (self.azure.auth == "harbor" and e.status == 429 and "no_capacity" in e.message
                        and not capacity_retry_used and deadline - time.monotonic() > 2):
                    capacity_retry_used = True
                    await asyncio.sleep(0.6)
                    continue
                if e.stale and not stale_retry_used:
                    stale_retry_used = True          # dead pooled connection: same model again
                    continue
                if e.reason in ("timeout", "content_filter") or not e.retryable:
                    raise
                i += 1
        if last is None:
            last = LLMError("timeout", "no time left for the request", model=models[0] if models else "")
        raise last

    async def _auth_headers(self) -> dict[str, str]:
        from .auth import AuthError  # local import: keeps textproc/polish importable in isolation

        if not self.base:
            raise LLMError("error", "azure.resource_host is not an Azure resource name", retryable=False)
        try:
            cred = await self.tokens.get(COGNITIVE_SCOPE)
        except AuthError as e:
            raise LLMError("error", str(e) if self.azure.auth == "harbor" else f"Azure sign-in needed: {e}", retryable=False) from None
        mode = getattr(self.tokens, "mode", None) or getattr(self.azure, "auth", "entra")
        if mode == "key":
            return {"api-key": cred}
        return {"Authorization": "Bearer " + cred}

    async def _stream(self, model: str, system: str, user: str, max_tokens: int, *,
                      first_token_deadline: float, deadline: float) -> LLMOutput:
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        headers.update(await self._auth_headers())
        client = self._ensure_client()
        body = {"model": model, "stream": True, "stream_options": {"include_usage": True},
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                "reasoning_effort": "none", "verbosity": "low", "temperature": 0,
                "max_completion_tokens": max_tokens}
        if model.startswith("gpt-6.3-astra"):
            body.pop("temperature")
            body.update(reasoning_effort="low", max_completion_tokens=max_tokens + 1024)
        url = self.base + "/openai/v1/chat/completions"
        loop = asyncio.get_running_loop()
        t_start = time.monotonic()
        parts: list[str] = []
        ttft: float | None = None
        finish: str | None = None
        usage: dict = {}
        got_response = False

        def to_loop(t_mono: float) -> float:
            return loop.time() + (t_mono - time.monotonic())

        try:
            async with asyncio.timeout_at(to_loop(first_token_deadline)) as tmo:
                async with client.stream("POST", url, json=body, headers=headers) as r:
                    got_response = True
                    self._last_ok = _now()
                    if r.status_code != 200:
                        raw = (await r.aread())[:4000].decode("utf-8", "replace")
                        raise self._http_error(r.status_code, raw, model)
                    async for line in r.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            d = json.loads(data)
                        except ValueError:
                            continue
                        if not isinstance(d, dict):
                            continue
                        if "error" in d and d["error"]:
                            err = json.dumps(d["error"])[:600]
                            if _is_content_filter(err):
                                raise LLMError("content_filter", "content filter (stream)", model=model)
                            raise LLMError("error", "error event in stream", retryable=True, model=model)
                        for ch in d.get("choices") or []:
                            if not isinstance(ch, dict):
                                continue
                            piece = (ch.get("delta") or {}).get("content") or ""
                            if piece and isinstance(piece, str):
                                if ttft is None:
                                    ttft = time.monotonic()
                                    tmo.reschedule(to_loop(deadline))
                                parts.append(piece)
                            if ch.get("finish_reason"):
                                finish = str(ch["finish_reason"])
                        if d.get("usage"):
                            usage = d["usage"]
                        if finish:
                            break      # don't wait ~60 ms for the trailing usage chunk
        except TimeoutError:
            if not got_response:
                self._suspect_pool()
            phase = "first token" if ttft is None else "completion"
            raise LLMError("timeout", f"no {phase} in time", model=model) from None
        except httpx.TransportError as e:
            raise LLMError("error", f"network: {type(e).__name__}", retryable=True, model=model,
                           stale=not got_response and isinstance(e, (httpx.RemoteProtocolError, httpx.ReadError,
                                                                     httpx.WriteError))) from None
        except httpx.HTTPError as e:
            raise LLMError("error", f"http: {type(e).__name__}", retryable=True, model=model) from None
        if finish == "content_filter":
            raise LLMError("content_filter", "output filtered", model=model)
        if finish is None:
            # the stream ended (END_STREAM / [DONE]) without a finish_reason: cut off, not an answer
            raise LLMError("error", "stream ended early", retryable=True, model=model)
        total = time.monotonic()
        self._last_ok = _now()
        return LLMOutput("".join(parts), model, None if ttft is None else int((ttft - t_start) * 1000),
                         int((total - t_start) * 1000), finish, usage)

    @staticmethod
    def _http_error(status: int, body: str, model: str) -> LLMError:
        if status == 400 and _is_content_filter(body):
            return LLMError("content_filter", "HTTP 400 content_filter", status=status, model=model)
        if status in (401, 403):
            return LLMError("error", f"HTTP {status}: Provider sign-in or access problem", status=status, model=model)
        retryable = status in (404, 408, 409, 429) or status >= 500
        code = ""
        try:
            code = str((json.loads(body).get("error") or {}).get("code") or "")
        except (ValueError, AttributeError):
            pass
        return LLMError("error", f"HTTP {status}{(' ' + code) if code else ''}", retryable=retryable,
                        status=status, model=model)


def _ms(t0: float) -> int:
    return int((time.monotonic() - t0) * 1000)
