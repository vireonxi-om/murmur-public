"""Deterministic text processing for the polish step (backends track).

Everything here is pure Python, fast and side-effect free, so it is safe on the hot path and in
the fallbacks. Behaviour contract: research/polish-prompts.md §3 (request blocks), §6
(post-processing), §7 (output guard + raw fallback), research/final-prompts.md (the prompts it
pairs with) and research/product-spec.md §5/§7/§9/§11 (styles, dictionary, app classifier,
filler-only recordings).

Public API
    Dictionary / DictEntry / parse_dictionary() / load_dictionary()   personal dictionary
    AppContext / classify_context() / context_line()                   app-context classifier
    fast_path()        text for short clean utterances that can skip the LLM ("smart" polish)
    fallback_clean()   deterministic raw cleanup (LLM timeout / filter / guard / offline)
    clean_output()     final-prompts.md §5 post-processing, verbatim
    postprocess()      clean_output() + sentinel routing -> (text, kind)
    check_output()     dictate output guard: guard() (§7, verbatim) + dropped_after_cue() (final
                       addendum, verbatim) + numbers_changed() (Murmur addition: no new number values)
    is_filler_only(), terminal_safe(), spoken_layout_used()

Kinds returned by postprocess(): "insert" | "answer" | "empty" | "need_selection".
"""
from __future__ import annotations

import difflib
import logging
import os
import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

log = logging.getLogger("murmur.textproc")

DEFAULT_DICTIONARY_PATH = "~/.config/murmur/dictionary.txt"
SYSTEM_WORDLIST = "/usr/share/dict/words"

# polish-prompts.md §3: vocabulary block limits
VOCAB_MAX_ENTRIES = 60
VOCAB_MAX_CHARS = 600
BEFORE_CURSOR_MAX = 200


# =============================================================================================
# Personal dictionary (product-spec.md §7)
# =============================================================================================
@dataclass(frozen=True)
class DictEntry:
    word: str                          # canonical spelling, e.g. "Marian", "gpt-live-transcribe"
    aliases: tuple[str, ...] = ()      # sound-alikes as the STT writes them, e.g. ("virion", "varion")


@dataclass
class Dictionary:
    """`~/.config/murmur/dictionary.txt`: one entry per line, optional aliases after `|`:

        Marian | virion, varion
        PipeWire
        gpt-live-transcribe | gpt live transcribe
        kubectl | cube cuddle
        # comments and blank lines are ignored
    """
    entries: list[DictEntry] = field(default_factory=list)

    def __bool__(self) -> bool:
        return bool(self.entries)

    @property
    def words(self) -> list[str]:
        return [e.word for e in self.entries]

    # ---------------------------------------------------------------- LLM vocabulary block
    def vocabulary_for(self, transcript: str, max_entries: int = VOCAB_MAX_ENTRIES,
                       max_chars: int = VOCAB_MAX_CHARS) -> list[str]:
        """Entries for the `<vocabulary>` block (polish-prompts.md §3): everything when it fits in
        ≤ max_entries / ≤ max_chars, else only the entries whose lowercase form or an alias
        appears (fuzzily) in the transcript."""
        words = self.words
        if not words:
            return []
        if len(words) <= max_entries and len(", ".join(words)) <= max_chars:
            return words
        scored = [(_match_score(e, transcript), i, e.word) for i, e in enumerate(self.entries)]
        hits = [w for sc, _i, w in sorted(scored, key=lambda x: (-x[0], x[1])) if sc > 0]
        out: list[str] = []
        for w in hits:
            if len(out) >= max_entries or len(", ".join(out + [w])) > max_chars:
                break
            out.append(w)
        return out

    # ---------------------------------------------------------------- STT keywords
    def keywords(self, max_n: int = 50) -> list[str]:
        """Canonical spellings for STT biasing (gpt-live-transcribe `keywords`)."""
        seen: list[str] = []
        for w in self.words:
            if w and w not in seen:
                seen.append(w)
            if len(seen) >= max_n:
                break
        return seen

    # ---------------------------------------------------------------- deterministic fixes
    def apply_aliases(self, text: str) -> str:
        """Deterministic replacement applied after the LLM (and in the raw fallback).

        product-spec.md §7: only aliases that are not ordinary words (whole word/phrase,
        case-insensitive, longest match first, output keeps the saved casing). Multi-word aliases
        always qualify; a single-word alias qualifies when it is not in the system word list.
        Canonical words with unusual casing ("PipeWire") are also re-cased when the lowercase form
        is not an ordinary word ("Pipewire" -> "PipeWire", but "gnome" is left alone).
        """
        if not text or not self.entries:
            return text
        for pattern, repl in self._alias_rules():
            text = pattern.sub(lambda _m, r=repl: r, text)
        return text

    def _alias_rules(self) -> list[tuple[re.Pattern, str]]:
        key = tuple(self.entries)
        cached = _ALIAS_RULE_CACHE.get(key)
        if cached is not None:
            return cached
        pairs: list[tuple[str, str]] = []
        for e in self.entries:
            for a in e.aliases:
                a = " ".join(a.split())
                if not a or a.lower() == e.word.lower():
                    continue
                if " " in a or "-" in a or not _is_ordinary_word(a):
                    pairs.append((a, e.word))
            w = e.word
            if w and " " not in w and any(c.isupper() for c in w[1:]) and not _is_ordinary_word(w):
                # mixed/odd casing worth restoring (PipeWire, iPhone); plain capitalised names
                # ("Priya") and ordinary words ("GNOME" ~ "gnome") are left to the LLM
                pairs.append((w, w))
        pairs.sort(key=lambda p: len(p[0]), reverse=True)
        rules = []
        for src, dst in pairs:
            body = r"\s+".join(re.escape(part) for part in src.split())
            pat = re.compile(rf"(?i)(?<![\w-]){body}(?![\w-])")
            rules.append((pat, dst))
        if len(_ALIAS_RULE_CACHE) > 16:
            _ALIAS_RULE_CACHE.clear()
        _ALIAS_RULE_CACHE[key] = rules
        return rules

    def alias_hit(self, text: str) -> bool:
        """True when an alias or a near-miss of an entry appears (the LLM should look at it)."""
        if not self.entries or not text:
            return False
        low = text.lower()
        for e in self.entries:
            for a in e.aliases:
                if a and re.search(rf"(?<![\w-]){re.escape(a.lower())}(?![\w-])", low):
                    return True
        return False


_ALIAS_RULE_CACHE: dict[tuple, list[tuple[re.Pattern, str]]] = {}


def parse_dictionary(text: str) -> Dictionary:
    entries: list[DictEntry] = []
    seen: set[str] = set()
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        word, _, rest = line.partition("|")
        word = " ".join(word.split())
        if not word or word.lower() in seen:
            continue
        aliases = tuple(a for a in (" ".join(x.split()) for x in rest.split(",")) if a)
        seen.add(word.lower())
        entries.append(DictEntry(word, aliases))
    return Dictionary(entries)


def load_dictionary(path: str | os.PathLike | None = DEFAULT_DICTIONARY_PATH) -> Dictionary:
    """Missing/unreadable file -> empty dictionary (never raises)."""
    if not path:
        return Dictionary()
    p = Path(os.path.expanduser(str(path)))
    try:
        return parse_dictionary(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return Dictionary()
    except (OSError, UnicodeDecodeError) as e:
        log.warning("dictionary %s unreadable: %s", p, e)
        return Dictionary()


class DictionaryFile:
    """A dictionary file that is re-read when its mtime changes (edits apply to the next dictation)."""

    def __init__(self, path: str | os.PathLike | None = DEFAULT_DICTIONARY_PATH) -> None:
        self.path = Path(os.path.expanduser(str(path))) if path else None
        self._mtime: float | None = -1.0
        self._dict = Dictionary()

    def get(self) -> Dictionary:
        if self.path is None:
            return self._dict
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            mtime = None
        if mtime != self._mtime:
            self._mtime = mtime
            self._dict = load_dictionary(self.path) if mtime is not None else Dictionary()
        return self._dict


@lru_cache(maxsize=1)
def _system_words() -> frozenset[str]:
    try:
        with open(SYSTEM_WORDLIST, encoding="utf-8", errors="replace") as fh:
            return frozenset(w.strip().lower() for w in fh if w.strip())
    except OSError:
        return frozenset()


def _is_ordinary_word(word: str) -> bool:
    """True for words found in the system word list. Without a word list every single word is
    treated as ordinary (conservative: no deterministic replacement)."""
    words = _system_words()
    if not words:
        return True
    w = word.lower()
    return w in words or w.rstrip("s") in words


def _match_score(entry: DictEntry, transcript: str) -> float:
    """1.0 when the entry or an alias appears as words in the transcript; otherwise the best fuzzy
    ratio (>= 0.8) of a same-length word window; 0 when nothing matches. Terms with digits and
    short terms (< 5 letters) only match exactly."""
    toks = re.findall(r"[a-z0-9]+", (transcript or "").lower())
    text = " " + " ".join(toks) + " "
    best = 0.0
    for cand in (entry.word,) + entry.aliases:
        parts = re.findall(r"[a-z0-9]+", cand.lower())
        if not parts:
            continue
        joined = " ".join(parts)
        if f" {joined} " in text or (len(parts) > 1 and f" {''.join(parts)} " in text):
            return 1.0
        if any(ch.isdigit() for ch in joined) or len(joined.replace(" ", "")) < 5:
            continue
        n = len(parts)
        sm = difflib.SequenceMatcher(None, "", joined)        # seq2 (the entry) is analysed once
        lj = len(joined)
        for i in range(0, max(0, len(toks) - n + 1)):
            window = " ".join(toks[i:i + n])
            # cheap exact upper bounds first (same result, ~20x faster on long dictionaries)
            if 2.0 * min(len(window), lj) / (len(window) + lj) < 0.8:
                continue
            sm.set_seq1(window)
            if sm.quick_ratio() < 0.8:
                continue
            r = sm.ratio()
            if r >= 0.8 and r > best:
                best = r
    return best


def prewarm(dictionary: Dictionary | None = None) -> None:
    """Load the system word list and build the alias rules now (start-up, in an executor) instead
    of on the first dictation (~20 ms)."""
    _system_words()
    if dictionary:
        dictionary._alias_rules()


# =============================================================================================
# App-context classifier (product-spec.md §9; polish-prompts.md §3 context line)
# =============================================================================================
CTX_TYPES = ("chat", "email", "ai_chat", "code", "terminal", "docs", "search", "form", "other")


@dataclass
class AppContext:
    app: str = "unknown"          # display name sent to the LLM ("Slack"); never the window title
    type: str = "other"           # one of CTX_TYPES, or "blocked" (password field)
    field: str = ""               # email | url | number | phone (input purpose hint)
    before_cursor: str = ""       # ≤ 200 chars before the caret (P1, when the IM provides it)
    user: str = ""                # display name for email sign-offs (write mode)

    @property
    def is_terminal(self) -> bool:
        return self.type == "terminal"

    @property
    def value_only(self) -> bool:
        """Search boxes and typed fields: just the value, no final period, no capitalisation."""
        return self.type == "search" or bool(self.field)


# Clutter.InputContentPurpose (GNOME 50): NORMAL=0 ALPHA=1 DIGITS=2 NUMBER=3 PHONE=4 URL=5 EMAIL=6
# NAME=7 PASSWORD=8 DATE=9 TIME=10 DATETIME=11 TERMINAL=12
_PURPOSES = {0: "normal", 1: "alpha", 2: "digits", 3: "number", 4: "phone", 5: "url", 6: "email",
             7: "name", 8: "password", 9: "date", 10: "time", 11: "datetime", 12: "terminal"}

_APP_NAMES: dict[str, str] = {
    "org.gnome.ptyxis": "Ptyxis", "ptyxis": "Ptyxis", "org.gnome.ptyxis.devel": "Ptyxis",
    "org.gnome.terminal": "GNOME Terminal", "gnome-terminal": "GNOME Terminal",
    "gnome-terminal-server": "GNOME Terminal", "org.gnome.console": "Console", "kgx": "Console",
    "kitty": "kitty", "alacritty": "Alacritty", "org.wezfurlong.wezterm": "WezTerm", "wezterm": "WezTerm",
    "foot": "foot", "footclient": "foot", "com.gexperts.tilix": "Tilix", "tilix": "Tilix",
    "com.mitchellh.ghostty": "Ghostty", "ghostty": "Ghostty", "org.kde.konsole": "Konsole",
    "konsole": "Konsole", "xterm": "xterm", "terminator": "Terminator",
    "com.raggesilver.blackbox": "Black Box", "xfce4-terminal": "Xfce Terminal",
    "firefox": "Firefox", "org.mozilla.firefox": "Firefox", "firefox-esr": "Firefox",
    "chromium": "Chromium", "chromium-browser": "Chromium", "org.chromium.chromium": "Chromium",
    "google-chrome": "Google Chrome", "google-chrome-stable": "Google Chrome",
    "com.google.chrome": "Google Chrome", "brave-browser": "Brave", "com.brave.browser": "Brave",
    "microsoft-edge": "Microsoft Edge", "com.microsoft.edge": "Microsoft Edge",
    "org.gnome.epiphany": "Web", "epiphany": "Web", "vivaldi-stable": "Vivaldi", "vivaldi": "Vivaldi",
    "opera": "Opera", "zen": "Zen Browser", "app.zen_browser.zen": "Zen Browser",
    "thunderbird": "Thunderbird", "org.mozilla.thunderbird": "Thunderbird",
    "net.thunderbird.thunderbird": "Thunderbird", "org.gnome.evolution": "Evolution",
    "evolution": "Evolution", "org.gnome.geary": "Geary", "geary": "Geary",
    "slack": "Slack", "com.slack.slack": "Slack", "discord": "Discord", "com.discordapp.discord": "Discord",
    "telegram-desktop": "Telegram", "org.telegram.desktop": "Telegram", "telegramdesktop": "Telegram",
    "signal-desktop": "Signal", "org.signal.signal": "Signal", "signal": "Signal",
    "teams-for-linux": "Teams", "com.github.ismaelmartinez.teams_for_linux": "Teams",
    "whatsapp": "WhatsApp", "whatsapp-for-linux": "WhatsApp", "zapzap": "WhatsApp",
    "com.rtosta.zapzap": "WhatsApp", "element": "Element", "im.riot.riot": "Element",
    "chatgpt": "ChatGPT", "com.openai.chatgpt": "ChatGPT", "chatgpt-desktop": "ChatGPT",
    "com.anthropic.claude": "Claude", "claude": "Claude", "claude-desktop": "Claude",
    "cherrystudio": "Cherry Studio", "cherry-studio": "Cherry Studio", "cherry studio": "Cherry Studio",
    "code": "VS Code", "code-url-handler": "VS Code", "com.visualstudio.code": "VS Code",
    "code-oss": "Code - OSS", "com.visualstudio.code.oss": "Code - OSS", "codium": "VSCodium",
    "com.vscodium.codium": "VSCodium", "cursor": "Cursor", "dev.zed.zed": "Zed", "zed": "Zed",
    "windsurf": "Windsurf", "org.gnome.builder": "Builder",
    "org.gnome.texteditor": "Text Editor", "gnome-text-editor": "Text Editor",
    "org.gnome.gedit": "gedit", "gedit": "gedit", "vim": "Vim", "gvim": "Vim", "nvim": "Neovim",
    "neovide": "Neovide", "emacs": "Emacs", "org.gnu.emacs": "Emacs",
    "libreoffice-writer": "LibreOffice Writer", "org.libreoffice.libreoffice.writer": "LibreOffice Writer",
    "libreoffice-calc": "LibreOffice Calc", "libreoffice-impress": "LibreOffice Impress",
    "obsidian": "Obsidian", "md.obsidian.obsidian": "Obsidian", "notion-app": "Notion",
    "org.gnome.nautilus": "Files", "nautilus": "Files", "spotify": "Spotify",
    "org.remmina.remmina": "Remmina", "org.gnome.settings": "Settings",
}

_TERMINAL_IDS = {"org.gnome.ptyxis", "ptyxis", "org.gnome.ptyxis.devel", "org.gnome.terminal",
                 "gnome-terminal", "gnome-terminal-server", "org.gnome.console", "kgx", "kitty",
                 "alacritty", "org.wezfurlong.wezterm", "wezterm", "foot", "footclient",
                 "com.gexperts.tilix", "tilix", "com.mitchellh.ghostty", "ghostty", "org.kde.konsole",
                 "konsole", "xterm", "terminator", "com.raggesilver.blackbox", "xfce4-terminal"}
_AGENT_TITLE_PREFIXES = ("codex", "claude", "gemini", "aider", "opencode")
_BROWSER_IDS = {"firefox", "org.mozilla.firefox", "firefox-esr", "chromium", "chromium-browser",
                "org.chromium.chromium", "google-chrome", "google-chrome-stable", "com.google.chrome",
                "brave-browser", "com.brave.browser", "microsoft-edge", "com.microsoft.edge",
                "org.gnome.epiphany", "epiphany", "vivaldi-stable", "vivaldi", "opera", "zen",
                "app.zen_browser.zen"}
_AI_IDS = {"chatgpt", "com.openai.chatgpt", "chatgpt-desktop", "com.anthropic.claude", "claude",
           "claude-desktop", "cherrystudio", "cherry-studio"}
_AI_TITLES = ("chatgpt", "claude", "gemini", "perplexity", "copilot")
_EMAIL_IDS = {"thunderbird", "org.mozilla.thunderbird", "net.thunderbird.thunderbird",
              "org.gnome.evolution", "evolution", "org.gnome.geary", "geary"}
_EMAIL_TITLES = ("gmail", "outlook", "proton mail", "inbox")
_CHAT_IDS = {"slack", "com.slack.slack", "discord", "com.discordapp.discord", "telegram-desktop",
             "org.telegram.desktop", "telegramdesktop", "signal-desktop", "org.signal.signal", "signal",
             "teams-for-linux", "com.github.ismaelmartinez.teams_for_linux", "whatsapp",
             "whatsapp-for-linux", "zapzap", "com.rtosta.zapzap", "element", "im.riot.riot"}
_CHAT_TITLES = ("whatsapp", "slack", "discord", "telegram", "teams", "messenger", "google chat")
_CODE_IDS = {"code", "code-url-handler", "com.visualstudio.code", "code-oss", "com.visualstudio.code.oss",
             "codium", "com.vscodium.codium", "cursor", "dev.zed.zed", "zed", "windsurf",
             "org.gnome.builder"}
_EDITOR_IDS = {"org.gnome.texteditor", "gnome-text-editor", "org.gnome.gedit", "gedit", "vim", "gvim",
               "nvim", "neovide", "emacs", "org.gnu.emacs"}
_DOCS_IDS = {"libreoffice-writer", "org.libreoffice.libreoffice.writer", "obsidian", "md.obsidian.obsidian",
             "notion-app"}
_DOCS_TITLES = ("google docs", "notion")
_CODE_FILE = re.compile(r"\.(py|pyi|js|mjs|cjs|jsx|ts|tsx|rs|go|c|cc|cpp|cxx|h|hh|hpp|java|kt|swift|sh|"
                        r"bash|zsh|fish|json|jsonc|yaml|yml|toml|ini|cfg|conf|xml|html|css|scss|sql|rb|"
                        r"php|lua|pl|r|cs|vue|svelte|dockerfile|makefile|gradle|nix)\b", re.I)


def _id_candidates(*ids: str) -> list[str]:
    out: list[str] = []
    for raw in ids:
        s = (raw or "").strip().lower()
        if not s or s.startswith("window:"):
            continue
        s = s.removesuffix(".desktop")
        for c in (s, s.split("_")[-1], s.split(".")[-1], s.replace(" ", "-")):
            if c and c not in out:
                out.append(c)
        if s.startswith("jetbrains-") or "jetbrains" in s:
            out.append("jetbrains")
    return out


def _app_display_name(cands: list[str], app_id: str, wm_class: str) -> str:
    for c in cands:
        if c in _APP_NAMES:
            return _APP_NAMES[c]
    for raw, is_id in ((app_id, True), (wm_class, False)):
        s = (raw or "").strip()
        if not s or s.lower().startswith("window:"):
            continue
        if is_id:
            s = re.sub(r"(?i)\.desktop$", "", s).split("_")[-1]     # snap ids: <snap>_<app>
        s = s.split(".")[-1] if "." in s else s
        s = re.sub(r"[-_]+", " ", s).strip()
        if s:
            return s if any(ch.isupper() for ch in s) else s.title()
    return "unknown"


def _purpose(ctx: Mapping) -> str:
    for key in ("purpose", "content_purpose", "input_purpose"):
        v = ctx.get(key)
        if v is None or v == "":
            continue
        if isinstance(v, bool):
            continue
        if isinstance(v, (int, float)):
            return _PURPOSES.get(int(v), "normal")
        return str(v).strip().lower()
    return ""


def classify_context(ctx: Mapping | None) -> AppContext:
    """Arm.context (app_id, wm_class, title, is_terminal [, purpose, before_cursor, user]) ->
    AppContext. Explicit `app` / `type` / `field` keys (tests, future callers) win.
    Titles are used locally only; they never reach the LLM (polish-prompts.md §3)."""
    ctx = ctx or {}
    app_id = str(ctx.get("app_id") or "")
    wm_class = str(ctx.get("wm_class") or "")
    title = str(ctx.get("title") or "")
    tl = title.lower()
    cands = _id_candidates(app_id, wm_class)
    cset = set(cands)
    name = str(ctx.get("app") or "") or _app_display_name(cands, app_id, wm_class)
    before = str(ctx.get("before_cursor") or "")[-BEFORE_CURSOR_MAX:]
    user = str(ctx.get("user") or "")
    field_hint = str(ctx.get("field") or "")
    explicit = str(ctx.get("type") or "")
    if explicit:
        return AppContext(name, explicit, field_hint, before, user)

    purpose = _purpose(ctx)
    browser = bool(cset & _BROWSER_IDS)

    def make(t: str, f: str = "") -> AppContext:
        return AppContext(name, t, f or field_hint, before, user)

    if purpose == "password":
        return make("blocked")
    if purpose == "terminal" or bool(ctx.get("is_terminal")) or bool(cset & _TERMINAL_IDS):
        stripped = re.sub(r"^[^a-z0-9]+", "", tl)
        if stripped.startswith(_AGENT_TITLE_PREFIXES) or "claude code" in tl:
            return make("ai_chat")
        return make("terminal")
    if purpose == "url":
        return make("search", "url")
    if purpose == "email":
        return make("form", "email")
    if purpose in ("number", "digits"):
        return make("form", "number")
    if purpose == "phone":
        return make("form", "phone")
    if cset & _AI_IDS or (browser and any(k in tl for k in _AI_TITLES)):
        return make("ai_chat")
    if cset & _EMAIL_IDS or (browser and any(k in tl for k in _EMAIL_TITLES)):
        return make("email")
    if cset & _CHAT_IDS or (browser and any(k in tl for k in _CHAT_TITLES)):
        return make("chat")
    if cset & _CODE_IDS or "jetbrains" in cset:
        return make("code")
    if cset & _EDITOR_IDS:
        head = title.split(" — ")[0].split(" - ")[0]
        if _CODE_FILE.search(head) and not re.search(r"\.(md|markdown|txt|rst)\b", head, re.I):
            return make("code")
        return make("docs")
    if cset & _DOCS_IDS or (browser and any(k in tl for k in _DOCS_TITLES)):
        return make("docs")
    return make("other")


_DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def today_str(t: float | None = None) -> str:
    """'Fri 20 Nov 2026' in English regardless of the process locale."""
    import time as _time
    tm = _time.localtime(t)
    return f"{_DAYS[tm.tm_wday]} {tm.tm_mday} {_MONTHS[tm.tm_mon - 1]} {tm.tm_year}"


def context_line(app: AppContext, mode: str, date: str | None = None) -> str:
    """`app: X; type: Y[; field: Z][; user: U; date: D]` (user/date in write mode only)."""
    parts = [f"app: {app.app or 'unknown'}", f"type: {app.type or 'other'}"]
    if app.field:
        parts.append(f"field: {app.field}")
    if mode == "write":
        if app.user:
            parts.append(f"user: {app.user}")
        parts.append(f"date: {date or today_str()}")
    return "; ".join(parts)


# =============================================================================================
# Guard (polish-prompts.md §7, verbatim) + raw fallback
# =============================================================================================
FILLERS = {"um", "uh", "er", "erm", "ah", "hmm", "mm", "like", "know", "mean", "so", "basically", "okay", "ok",
           "well", "actually", "just", "yeah", "right", "hey", "oh"}
STOP = {"the", "a", "an", "and", "or", "but", "to", "of", "in", "on", "for", "at", "is", "it", "this", "that",
        "be", "with", "by", "as", "are", "was", "were", "i", "me", "my", "we", "you", "your", "our", "he", "she",
        "they", "them", "his", "her", "its", "s", "ll", "re", "ve", "d", "m", "t", "do", "can", "will", "would",
        "could", "should", "please", "there", "here", "then", "than", "if", "not", "no"}
SPOKEN = {"comma", "period", "full", "stop", "question", "mark", "exclamation", "point", "colon", "semicolon",
          "dash", "hyphen", "underscore", "dot", "slash", "backslash", "quote", "unquote", "end", "open", "close",
          "bracket", "brackets", "paren", "parenthesis", "new", "line", "paragraph", "hash", "star", "asterisk",
          "pipe", "tilde", "plus", "minus", "equals", "percent", "dollar", "dollars", "rupee", "rupees", "sign",
          "ampersand", "space", "tab", "camel", "snake", "case", "caps", "all", "scratch", "delete", "never",
          "mind", "wait", "sorry", "rather", "make"}
NUMS = set("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
           "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred "
           "thousand lakh lakhs crore crores million billion first second third fourth fifth sixth seventh "
           "eighth ninth tenth half quarter st nd rd th am pm k gb mb kb".split())
CUES = re.compile(r"\b(scratch that|delete that|never ?mind|no,? wait|wait|sorry|i mean|actually|make (that|it)"
                  r"|rather|no)\b", re.I)


def _toks(s: str) -> list[str]:
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", s or "")          # getUserById -> get User By Id
    return re.findall(r"[a-z]+|\d+", s.lower())


def _non_latin_letters(s: str) -> int:
    return sum(1 for ch in s or "" if ord(ch) > 0x24F and unicodedata.category(ch).startswith("L"))


def guard(transcript: str, output: str, vocabulary: Iterable[str] = ()) -> str | None:
    """None = output accepted; otherwise a reason string and the caller falls back to the raw
    transcript (polish-prompts.md §7, verbatim; 0 false positives on 1,446 passing outputs)."""
    t_in, t_out = _toks(transcript), _toks(output)
    vocab = set(_toks(" ".join(vocabulary)))
    skip = FILLERS | STOP | SPOKEN | NUMS
    in_set, out_set = set(t_in), set(t_out)
    in_content = [w for w in t_in if w not in skip and not w.isdigit()]
    out_content = [w for w in t_out if w not in STOP and not w.isdigit() and w not in NUMS]
    novel = [w for w in out_content if w not in in_set and w not in vocab]
    dropped = [w for w in in_content if w not in out_set]
    cue = bool(CUES.search(transcript or ""))
    if "```" in output and "```" not in transcript:
        return "code-fence"
    if _non_latin_letters(output) >= 3 and _non_latin_letters(transcript) == 0:
        return "script-changed"
    if not output.strip():
        return None if (cue or not in_content) else "empty-without-cue"
    if len(output) > 1.6 * len(transcript) + 30:
        return "too-long"
    if len(novel) >= 3 and len(novel) / max(1, len(out_content)) > 0.3:
        return "novel-words"
    if not cue and len(dropped) >= 3 and len(dropped) / max(1, len(in_content)) > 0.3:
        return "dropped-words"
    return None


def dropped_after_cue(transcript: str, output: str) -> str | None:
    """Addendum to guard() (research/final-prompts.md §5, verbatim): guard() skips its dropped-words
    check when the transcript has a self-correction cue, but corrections erase words BEFORE a cue,
    never after it. Run it when guard() returns None; non-None means raw fallback."""
    cues = list(CUES.finditer(transcript or ""))
    if not cues or not (output or "").strip():
        return None
    skip = FILLERS | STOP | SPOKEN | NUMS
    tail = [w for w in _toks(transcript[cues[-1].end():]) if w not in skip and not w.isdigit()]
    kept = set(_toks(output))
    dropped = [w for w in tail if w not in kept]
    if len(dropped) >= 3 and len(dropped) / max(1, len(tail)) > 0.5:
        return "dropped-after-cue"
    return None


def check_output(transcript: str, output: str, vocabulary: Iterable[str] = ()) -> str | None:
    """Dictate guard: guard() (§7) then dropped_after_cue() (final-prompts.md §5) then
    numbers_changed() (Murmur addition, see below). None = accept."""
    return (guard(transcript, output, vocabulary) or dropped_after_cue(transcript, output)
            or numbers_changed(transcript, output))


# ---- number preservation (addition): a dictation may reformat numbers ("forty five lakh rupees" ->
# "₹45 lakh", "ten thirty" -> "10:30", "nine eight seven..." -> "9876543210") or drop them in a
# self-correction ("five, no wait, six" -> "6"), but must never produce a number value that the
# transcript does not contain (seen live: "45 lakh rupees ... 1,20,000" -> "₹1,20,000 ... ₹1,20,000").
_NUM_UNITS = {"zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
              "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
              "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19}
_NUM_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fourty": 40, "fifty": 50, "sixty": 60, "seventy": 70,
             "eighty": 80, "ninety": 90}
_NUM_SCALES = {"hundred": 100, "thousand": 1000, "lakh": 100_000, "lakhs": 100_000, "lac": 100_000,
               "crore": 10_000_000, "crores": 10_000_000, "million": 1_000_000, "billion": 1_000_000_000,
               "k": 1000}
_NUM_ORD = {"first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6, "seventh": 7, "eighth": 8,
            "ninth": 9, "tenth": 10, "eleventh": 11, "twelfth": 12, "thirteenth": 13, "fourteenth": 14,
            "fifteenth": 15, "sixteenth": 16, "seventeenth": 17, "eighteenth": 18, "nineteenth": 19,
            "twentieth": 20, "thirtieth": 30}
_LIST_MARKER = re.compile(r"(?m)^\s*\d{1,2}[.)]\s+")


def _num_tokens(text: str) -> list[str]:
    s = unicodedata.normalize("NFKC", text or "").lower()
    s = _LIST_MARKER.sub(" ", s)                                   # "1. Book…" list numbering
    s = re.sub(r"(?<=\d),(?=\d)", "", s)                           # 12,500 / 1,20,000
    s = re.sub(r"(?<=\d):(?=\d)", " ", s)                          # 10:30 -> 10 30
    s = re.sub(r"(?<![\d.₹$€£])\b([01]?\d|2[0-3])\.([0-5]\d)\b(?!\.\d)(?!\s*(?:%|percent))", r"\1 \2", s)
    s = re.sub(r"(\d)(st|nd|rd|th)\b", r"\1", s)                   # 3rd -> 3
    s = re.sub(r"(?<=\d)\.(?=\d)", "<dot>", s)
    s = re.sub(r"[^a-z0-9<>]+", " ", s).replace("<dot>", ".")
    s = re.sub(r"\b(\d+(?:\.\d+)?)k\b", r"\1 k", s)                # 5k -> 5 k
    return _parse_number_words(s.split())


def _fmt_num(v: float) -> str:
    return str(int(round(v))) if abs(v - round(v)) < 1e-9 else ("%.6f" % v).rstrip("0").rstrip(".")


def _parse_number_words(toks: list[str]) -> list[str]:
    """Greedy number-word / digit+scale parsing (from bench/stt_textnorm.py): numbers -> digits."""
    out: list[str] = []
    i, n = 0, len(toks)
    isnum = re.compile(r"\d+(\.\d+)?$").match
    while i < n:
        t = toks[i]
        if not (t in _NUM_UNITS or t in _NUM_TENS or t in _NUM_ORD or isnum(t)):
            out.append(t)
            i += 1
            continue
        total, current, last, j, used, dec = 0.0, 0.0, None, i, False, None
        while j < n:
            w = toks[j]
            if w in _NUM_TENS and last in (None, "hundred", "scale"):
                current += _NUM_TENS[w]; last = "tens"; j += 1; used = True; continue
            if w in _NUM_UNITS and (last in (None, "hundred", "scale") or (last == "tens" and _NUM_UNITS[w] < 10)):
                v = _NUM_UNITS[w]
                if last == "tens" and v == 0:
                    break
                current += v; last = "teen" if v >= 10 else "unit"; j += 1; used = True
                if w == "zero" and current == 0 and total == 0:
                    break
                continue
            if w in _NUM_ORD and (last in (None, "hundred", "scale") or (last == "tens" and _NUM_ORD[w] < 10)):
                current += _NUM_ORD[w]; j += 1; used = True; break      # "twenty first" -> 21
            if isnum(w) and last in (None, "hundred", "scale"):
                current += float(w); j += 1; used = True; last = "digit"; continue
            if w == "hundred" and used and last in ("unit", "teen", "tens", "digit") and current < 100:
                current *= 100; last = "hundred"; j += 1; continue
            if w in _NUM_SCALES and w != "hundred" and used and last in ("unit", "teen", "tens", "hundred", "digit"):
                total += current * _NUM_SCALES[w]; current = 0; last = "scale"; j += 1; continue
            if w == "and" and last in ("hundred", "scale") and j + 1 < n and \
                    (toks[j + 1] in _NUM_UNITS or toks[j + 1] in _NUM_TENS or toks[j + 1] in _NUM_ORD):
                j += 1; continue
            if w == "point" and used and last in ("unit", "teen", "tens", "digit") and j + 1 < n:
                digs, k = [], j + 1
                while k < n and toks[k] in _NUM_UNITS and _NUM_UNITS[toks[k]] < 10:
                    digs.append(str(_NUM_UNITS[toks[k]])); k += 1
                if digs:
                    dec, j = "".join(digs), k
                break
            break
        if not used:
            out.append(t)
            i += 1
            continue
        s = _fmt_num(total + current)
        if dec is not None:
            s = s.split(".")[0] + "." + dec
            if j < n and toks[j] in _NUM_SCALES and toks[j] != "hundred":    # "three point two million"
                s = _fmt_num(float(s) * _NUM_SCALES[toks[j]]); j += 1
        out.append("#" + s)
        i = j
    return out


def numbers_changed(transcript: str, output: str) -> str | None:
    """Dictate guard addition: every number in the output must come from the transcript (multiset;
    a run of adjacent numbers may be joined or split, e.g. spoken phone digits or "twenty twenty
    six"). Dropped numbers are fine (self-corrections). None = accept."""
    if not output or not re.search(r"\d", output):
        return None
    tin, tout = _num_tokens(transcript), _num_tokens(output)

    def runs(toks: list[str]) -> list[list[str]]:
        out, cur = [], []
        for t in toks:
            if t.startswith("#"):
                cur.append(t[1:])
            elif cur:
                out.append(cur)
                cur = []
        if cur:
            out.append(cur)
        return out

    budget: dict[str, int] = {}
    joined_in: set[str] = set()
    for r in runs(tin):
        for v in r:
            budget[v] = budget.get(v, 0) + 1
        for a in range(len(r)):
            for b in range(a + 2, min(len(r), a + 12) + 1):
                joined_in.add("".join(r[a:b]))
    novel: list[str] = []
    for r in runs(tout):
        whole = "".join(r)
        if len(r) > 1 and budget.get(whole, 0) > 0:             # "98765 43210" for "9876543210"
            budget[whole] -= 1
            continue
        for v in r:
            if budget.get(v, 0) > 0:
                budget[v] -= 1
            elif v not in joined_in:                              # "2026" for "twenty twenty six"
                novel.append(v)
    return f"number-changed {novel[:3]}" if novel else None


FILLER_RE = re.compile(r"(?i)(?<![\w'])(?:um+|uh+|erm+|er|ah+|hmm+|mm+)(?![\w'])(?:[ \t]*[,.]){0,2}\s*")

# Spoken punctuation as MAI writes it: the command word followed by MAI's own mark
# ("Hey Priya comma, new line. I've pushed the fix period. Can you test it question mark?").
_NEWLINE_CMD = re.compile(r"(?i)(?:(?<=[,.;:!?])|^)[ \t]*new (line|paragraph)[ \t]*[.,]?(?:[ \t]+|$)")
_PUNCT_CMDS = [
    (re.compile(r"(?i)(?<=[\w)\"'])[ \t]+comma[ \t]*,(?=\s|$)"), ","),
    (re.compile(r"(?i)(?<=[\w)\"'])[ \t]+(?:period|full stop)[ \t]*\.(?=\s|$)"), "."),
    (re.compile(r"(?i)(?<=[\w)\"'])[ \t]+question mark[ \t]*[?.](?=\s|$)"), "?"),
    (re.compile(r"(?i)(?<=[\w)\"'])[ \t]+exclamation (?:mark|point)[ \t]*[!.](?=\s|$)"), "!"),
]


def spoken_layout_used(transcript: str) -> bool:
    """The speaker dictated a line/paragraph break as its own phrase ("…, new line. …")."""
    return bool(_NEWLINE_CMD.search(transcript or ""))


def _convert_spoken_punctuation(t: str) -> str:
    """Conservative: only when the utterance shows the speaker is dictating punctuation (a
    stand-alone "new line"/"new paragraph", or ≥ 2 punctuation words followed by their own mark).
    "Remove the comma after the first word" stays as words."""
    hits = sum(len(p.findall(t)) for p, _ in _PUNCT_CMDS)
    if not (spoken_layout_used(t) or hits >= 2):
        return t
    for pat, sym in _PUNCT_CMDS:
        t = pat.sub(sym, t)

    def nl(m: re.Match) -> str:
        return "\n\n" if m.group(1).lower() == "paragraph" else "\n"

    t = _NEWLINE_CMD.sub(nl, t)
    # capitalise the first letter of each new line
    t = re.sub(r"(\n)([a-z])", lambda m: m.group(1) + m.group(2).upper(), t)
    return t


def fallback_clean(t: str, ctx_type: str = "other", *, field: str = "",
                   dictionary: Dictionary | None = None) -> str:
    """Deterministic raw cleanup used when the LLM is skipped, unavailable, times out, is
    filtered, or the guard fires (polish-prompts.md §7, plus: MAI's spoken punctuation when the
    speaker clearly dictated it, terminal newlines -> spaces, dictionary aliases)."""
    t = unicodedata.normalize("NFC", t or "")
    t = FILLER_RE.sub("", t)
    t = _convert_spoken_punctuation(t)
    t = re.sub(r"[ \t]+([,.;:!?])", r"\1", t)
    t = re.sub(r"([,;:])(?:[ \t]*[,;:])+", r"\1", t)
    t = re.sub(r"^[\s,;:.]+", "", t)
    t = re.sub(r"[ \t]{2,}", " ", t)
    t = "\n".join(ln.strip() for ln in t.split("\n")).strip()
    value_only = ctx_type == "search" or bool(field) or ctx_type == "field"
    if ctx_type == "terminal":
        t = terminal_safe(t).rstrip(".")
    elif value_only:
        t = t.rstrip(".")
    elif t:
        t = t[0].upper() + t[1:]
        if ctx_type == "chat" and t.endswith(".") and not t.endswith(".."):
            t = t[:-1]
    if dictionary:
        t = dictionary.apply_aliases(t)
    return t


def is_filler_only(t: str) -> bool:
    """"Um, uh..." -> True: nothing to insert, skip the LLM (product-spec.md §11.6)."""
    return not re.sub(r"[\W_]+", "", FILLER_RE.sub("", t or ""))


def terminal_safe(t: str) -> str:
    """A committed newline would press Enter and run the command: newlines -> spaces."""
    return re.sub(r"[ \t]*\r?\n[ \t\r\n]*", " ", t or "").strip()


# =============================================================================================
# Fast path ("smart" polish): short clean utterances skip the LLM (product-spec.md P1)
# =============================================================================================
FAST_MAX_WORDS = 4
_FAST_BLOCK = set(
    # fillers and hedges the LLM would remove
    "um umm uh uhh uhm er erm ah ahh hmm hm mm mmm like so basically literally kinda sorta "
    # self-correction cues
    "no nope wait sorry actually scratch never mind rather make delete cancel undo instead oops "
    "correction meant "
    # spoken symbols / layout
    "comma period stop question exclamation colon semicolon dash hyphen underscore dot slash "
    "backslash quote unquote bracket brackets paren parenthesis hash hashtag asterisk star tilde "
    "ampersand percent dollar dollars rupee rupees line paragraph newline tab caps emoji apostrophe "
    "ellipsis equals plus minus "
    # number words (digits rules apply)
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred "
    "thousand lakh lakhs crore crores million billion dozen first second third fourth fifth "
    "sixth seventh eighth ninth tenth half quarter".split())
_FAST_ALLOWED = re.compile(r"^[A-Za-z' ,.!?’]+$")


def fast_path(transcript: str, app: AppContext, dictionary: Dictionary | None = None) -> str | None:
    """Text to insert without calling the LLM, or None when the utterance needs it.

    Eligible: ≤ 4 words, letters and basic punctuation only, no digits, fillers, correction cues,
    spoken symbols or number words, no dictionary alias, prose context (not terminal / code /
    search / form fields), no before-cursor continuation. Saves ~0.7 s on "Yes", "Thanks!",
    "Sounds good."."""
    t = " ".join((transcript or "").split())
    if not t or app.type in ("terminal", "code", "search", "form", "blocked") or app.field:
        return None
    if app.before_cursor.strip():
        return None
    if not _FAST_ALLOWED.match(t):
        return None
    words = re.findall(r"[A-Za-z]+(?:['’][A-Za-z]+)?", t)
    if not words or len(words) > FAST_MAX_WORDS:
        return None
    low = [w.lower() for w in words]
    if any(w in _FAST_BLOCK for w in low):
        return None
    joined = " ".join(low)
    if re.search(r"\b(you know|i mean)\b", joined):
        return None
    if dictionary and (dictionary.alias_hit(t) or _near_dictionary_word(low, dictionary)):
        return None
    out = t[0].upper() + t[1:]
    out = re.sub(r"\s+([,.!?])", r"\1", out)
    if app.type == "chat":
        if out.endswith(".") and not out.endswith(".."):
            out = out[:-1]
    elif not out.endswith((".", "!", "?")):
        out += "."
    if dictionary:
        out = dictionary.apply_aliases(out)
    return out


def _near_dictionary_word(words: list[str], dictionary: Dictionary) -> bool:
    """A word that sounds like (but is not spelled like) a dictionary entry -> let the LLM fix it."""
    vocab = [w.lower() for w in dictionary.words if " " not in w]
    for w in words:
        if len(w) < 4:
            continue
        for v in vocab:
            if w != v and difflib.SequenceMatcher(None, w, v).ratio() >= 0.75:
                return True
    return False


# =============================================================================================
# Post-processing of LLM output (research/final-prompts.md §5, exact order) + sentinel routing
# =============================================================================================
EMPTY_SENTINELS = ("<empty/>", "<empty />")
_FENCE = re.compile(r"^```[\w+-]*\n(.*?)\n```$", re.S)
_CURLY = str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"'})
_ANSWER = re.compile(r"^\s*ANSWER\s*:\s*", re.I)
NEW_LINE = re.compile(r"\bnew ?line\b", re.I)
NEW_PARA = re.compile(r"\b(?:new|next) paragraph\b", re.I)
DOUBLE_NL = re.compile(r"\bnew ?line\W+new ?line\b", re.I)


@dataclass
class Processed:
    text: str
    kind: str                     # insert | answer | empty | need_selection


def clean_output(mode: str, ctx_type: str, transcript: str, selection: str, text: str) -> str:
    """research/final-prompts.md §5 `postprocess()`, verbatim (reproduced the bench's
    post-processing on 1,921 graded outputs with 0 mismatches)."""
    src = (selection or "") + (transcript or "")
    t = (text or "").strip()
    t = "\n".join(ln.rstrip() for ln in t.split("\n"))             # 1. markdown hard-break spaces
    if t in EMPTY_SENTINELS:                                        # 2. insert nothing
        return ""
    m = _FENCE.match(t)
    if m and "```" not in src:                                       # 3. unwrap one wrapping fence
        t = m.group(1).strip("\n")
    if len(t) >= 2 and ((t[0] == t[-1] and t[0] in "\"'" and t.count(t[0]) == 2)
                        or (t[0] == "“" and t[-1] == "”" and t.count("“") == 1)) \
            and not src.lstrip().startswith(t[0]):
        t = t[1:-1].strip()                                          # 4. unwrap wrapping quotes
    if mode == "write" and ctx_type == "email":
        t = re.sub(r"^Subject:[^\n]*\n+", "", t)                     # 5. no subject line
    if not any(q in src for q in "‘’“”"):
        t = t.translate(_CURLY)                                      # 6. straight ASCII quotes
    if (mode == "dictate" and ctx_type != "email" and NEW_LINE.search(src)
            and not NEW_PARA.search(src) and not DOUBLE_NL.search(src)):
        t = re.sub(r"\n[ \t]*\n+", "\n", t)                          # 7. spoken "new line" = one break
    if ctx_type == "terminal" and mode in ("dictate", "write"):
        t = re.sub(r"\s*\n\s*", " ", t).strip()                      # 8. a newline would press Enter
    return t


def postprocess(output: str, *, mode: str, app: AppContext, transcript: str = "",
                selection: str = "") -> Processed:
    """LLM output -> (text, kind): clean_output() (final-prompts.md §5), the before-cursor echo
    strip (polish-prompts.md §9), then sentinel routing: `<empty/>` -> empty, write `NEED_SELECTION`
    -> need_selection, command/write `ANSWER: ` -> answer (never replaces the selection).
    The dictate guard is applied by the caller."""
    raw = (output or "").strip()
    if raw.lower() in ("<empty/>", "<empty />", "<empty>"):
        return Processed("", "empty")
    t = clean_output(mode, app.type, transcript, selection, output)
    if mode == "dictate":
        t = _strip_before_cursor_echo(t, app.before_cursor)
    if mode == "write" and t.strip() == "NEED_SELECTION":
        return Processed("", "need_selection")
    m = _ANSWER.match(t) if mode in ("command", "write") else None
    # any case ("Answer:", "answer:") routes to the answer bubble (never typed), except a rewrite of a
    # selection that itself starts with "answer:" in that spelling
    if m and (m.group(0).strip().startswith("ANSWER")
              or not (selection or "").lstrip().lower().startswith(m.group(0).strip().lower()[:6])):
        ans = t[m.end():].strip()
        return Processed(ans, "answer" if ans else "empty")
    t = t.strip()
    return Processed(t, "insert" if t else "empty")


# ---- command/write output guard (selected text is untrusted: it can carry an injected instruction).
# A result that brings in a link, a download-and-run / privileged shell pattern, or an account-like
# number that is in neither the spoken request nor the selection is shown for review (answer bubble)
# instead of being typed over the selection or onto a shell prompt.
_URL = re.compile(r"(?i)\b(?:https?|ftp|sftp|file|ssh|git)://[^\s<>\"'`)\]}]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+")
_SHELL_RISKS = (
    ("download piped to a shell",
     re.compile(r"(?i)\b(?:curl|wget|fetch)\b[^\n|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|c|fi)?sh\b")),
    ("download piped to an interpreter",
     re.compile(r"(?i)\b(?:curl|wget)\b[^\n|;&]*\|\s*(?:sudo\s+)?(?:python[0-9.]*|perl|ruby|node|php)\b")),
    ("downloaded script run by a shell",
     re.compile(r"(?i)\b(?:ba|z|da|k)?sh\s+(?:-c\s+)?[\"']?(?:<\(|\$\(|`)\s*(?:curl|wget)\b")),
    ("decoded payload run by a shell", re.compile(r"(?i)\bbase64\s+(?:-d|--decode)\b[^\n]*\|\s*(?:ba|z)?sh\b")),
    ("eval", re.compile(r"(?i)(?<![\w-])eval\s")),
    ("sudo", re.compile(r"(?i)(?<![\w-])sudo\b")),
    ("recursive delete", re.compile(r"(?i)(?<![\w-])rm\s+(?:-\w*[rR]\w*\s+-\w*[fF]|-\w*[fF]\w*\s+-\w*[rR]|-\w*(?:rf|fr)\w*)\b")),
    ("raw network shell", re.compile(r"(?i)/dev/(?:tcp|udp)/|\bnc\b[^\n]*\s-[ec]\b")),
)
_IBAN = re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b")
_IFSC = re.compile(r"\b[A-Z]{4}0[A-Z0-9]{6}\b")
_LONG_NUMBER = re.compile(r"\d(?:[ -]?\d){8,}")


def _hosts(text: str) -> set[str]:
    out = set()
    for m in _URL.finditer(text or ""):
        u = m.group(0).lower()
        host = re.sub(r"^[a-z]+://", "", u).split("/")[0].split("?")[0].split("#")[0]
        host = host.rsplit("@", 1)[-1].split(":")[0].rstrip(".,;")
        if host:
            out.add(host)
    return out


def command_output_risk(output: str, request: str, selection: str) -> str | None:
    """None when the command/write result only uses links, risky shell patterns and account-like
    numbers that already appear in the spoken request or the selection; otherwise a short reason
    (no user text). Used only when untrusted selected text was part of the prompt."""
    out = output or ""
    src = f"{request or ''}\n{selection or ''}"
    src_low = src.lower()
    for host in sorted(_hosts(out)):
        if host not in src_low:
            return "new link"
    for name, pat in _SHELL_RISKS:
        if pat.search(out) and not pat.search(src):
            return name
    src_digits = {re.sub(r"\D", "", m.group(0)) for m in _LONG_NUMBER.finditer(src)}
    src_compact = re.sub(r"[\s-]", "", src)
    for m in _LONG_NUMBER.finditer(out):
        d = re.sub(r"\D", "", m.group(0))
        if d not in src_compact and not any(d in s for s in src_digits):
            return "new account-like number"
    for pat in (_IBAN, _IFSC):
        for m in pat.finditer(out):
            if m.group(0).replace(" ", "") not in src.replace(" ", ""):
                return "new account code"
    return None


def _strip_before_cursor_echo(t: str, before: str) -> str:
    """Some models repeat the before-cursor text; drop an output prefix equal to its tail."""
    b = " ".join((before or "").split())
    if not b or not t:
        return t
    tl = t.lower()
    clause = re.split(r"(?<=[.!?])\s+", b)[-1]
    for cand in (b, clause):
        c = cand.strip()
        if len(c) >= 12 and tl.startswith(c.lower()):
            rest = t[len(c):].lstrip()
            if rest:
                return rest
    return t
