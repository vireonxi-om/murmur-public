"""Dictation history: ``~/.local/share/murmur/history.jsonl`` (``$XDG_DATA_HOME`` respected).

One JSON object per line, oldest first; the last ``MAX_ENTRIES`` (500) are kept. Directory mode
0700, file mode 0600 (it holds what the user dictated). Write failures are logged, never fatal.

Entry fields: ``ts`` (ISO 8601 local time with offset, ms precision, e.g.
"2026-11-20T01:23:45.123+05:30"), ``session``, ``mode`` (dictate|command|write), ``app``, ``kind``,
``raw``, ``text``, ``polished``, ``stt_model``, ``llm_model``, ``audio_ms``, ``stt_final_ms``,
``llm_ms``, ``total_ms``; later ``pasted`` (bool) and ``paste_ms`` when the extension reports it.
``GetHistory`` returns the contract subset ``{ts, mode, app, raw, text, total_ms}``, newest first.
"""
from __future__ import annotations

import collections
import datetime as _dt
import json
import logging
import os
from pathlib import Path
from typing import Any

from .config import data_dir

log = logging.getLogger("murmur.history")

MAX_ENTRIES = 500
TRIM_SLACK = 50                 # rewrite the file once it grows this far past MAX_ENTRIES
PUBLIC_KEYS = ("ts", "mode", "app", "raw", "text", "total_ms")


def now_iso() -> str:
    return _dt.datetime.now().astimezone().isoformat(timespec="milliseconds")


def default_history_path() -> Path:
    return data_dir() / "history.jsonl"


class History:
    def __init__(self, path: str | os.PathLike | None = None, max_entries: int = MAX_ENTRIES) -> None:
        self.path = Path(path) if path else default_history_path()
        self.max_entries = max(1, int(max_entries))
        self._entries: collections.deque[dict[str, Any]] = collections.deque(maxlen=self.max_entries)
        self._file_lines = 0
        self._loaded = False

    # ------------------------------------------------------------------ io helpers
    def _ensure_dir(self) -> None:
        d = self.path.parent
        if not d.exists():
            d.mkdir(parents=True, mode=0o700, exist_ok=True)
        try:
            if (d.stat().st_mode & 0o077) and d.name == "murmur":
                os.chmod(d, 0o700)
        except OSError:
            pass

    def _open_append(self):
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_CLOEXEC, 0o600)
        try:
            if os.fstat(fd).st_mode & 0o077:
                os.fchmod(fd, 0o600)
        except OSError:
            pass
        return os.fdopen(fd, "a", encoding="utf-8")

    def _rewrite(self) -> None:
        tmp = self.path.with_name(self.path.name + ".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            for e in self._entries:
                fh.write(json.dumps(e, ensure_ascii=False) + "\n")
        os.replace(tmp, self.path)
        self._file_lines = len(self._entries)

    # ------------------------------------------------------------------ api
    def load(self) -> None:
        """Read the existing file (corrupt lines are skipped). Safe to call more than once."""
        self._entries.clear()
        self._file_lines = 0
        self._loaded = True
        try:
            if self.path.exists() and self.path.stat().st_mode & 0o077:
                os.chmod(self.path, 0o600)
            with open(self.path, encoding="utf-8") as fh:
                for line in fh:
                    self._file_lines += 1
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        e = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(e, dict):
                        self._entries.append(e)
        except FileNotFoundError:
            pass
        except OSError as e:
            log.error("cannot read history %s: %s", self.path, e)

    def append(self, entry: dict[str, Any]) -> None:
        if not self._loaded:
            self.load()
        e = dict(entry)
        e.setdefault("ts", now_iso())
        self._entries.append(e)
        try:
            self._ensure_dir()
            with self._open_append() as fh:
                fh.write(json.dumps(e, ensure_ascii=False) + "\n")
            self._file_lines += 1
            if self._file_lines > self.max_entries + TRIM_SLACK:
                self._rewrite()
        except OSError as err:
            log.error("cannot write history %s: %s", self.path, err)

    def update(self, session: str, **fields: Any) -> bool:
        """Merge ``fields`` into the newest entry of ``session``; rewrites the file."""
        if not self._loaded:
            self.load()
        for e in reversed(self._entries):
            if e.get("session") == session:
                e.update(fields)
                try:
                    self._ensure_dir()
                    self._rewrite()
                except OSError as err:
                    log.error("cannot update history %s: %s", self.path, err)
                return True
        return False

    def recent(self, limit: int = 0) -> list[dict[str, Any]]:
        """Newest first; ``limit`` 0 = everything kept."""
        if not self._loaded:
            self.load()
        items = list(reversed(self._entries))
        return items[:limit] if limit and limit > 0 else items

    def to_json(self, limit: int = 0) -> str:
        """The GetHistory payload: JSON array, newest first, contract keys only."""
        out = []
        for e in self.recent(limit):
            out.append({
                "ts": str(e.get("ts", "")),
                "mode": str(e.get("mode", "")),
                "app": str(e.get("app", "")),
                "raw": str(e.get("raw", "")),
                "text": str(e.get("text", "")),
                "total_ms": int(e.get("total_ms", 0) or 0),
            })
        return json.dumps(out, ensure_ascii=False)

    def __len__(self) -> int:
        if not self._loaded:
            self.load()
        return len(self._entries)
