"""Small append-only filter for Murmur's Live input transcript.

Keep only the ambiguous tail (for example, "um" might become "umbrella")
out of the editor. Never rewrite text that has already been typed.
"""
import re

# Leave quoted words, identifiers, "uh-huh", and meaningful phrases such as
# "I mean", "like" and "I laughed" alone. Only remove labelled non-speech.
_FILLER = re.compile(r"(?:u+(?:h+m*|m+)|e+r+m+)", re.I)
_POSSIBLE = re.compile(r"(?:u+h*m*|e+r*m*)", re.I)
_SOUNDS = (
    "laugh", "laughs", "laughed", "laughing", "laughter", "soft laughter",
    "chuckle", "chuckles", "chuckling", "giggle", "giggles", "giggling",
    "breath", "breathing", "breathes", "inhales", "exhales", "sigh", "sighs",
    "cough", "coughs", "coughing", "clears throat", "throat clearing",
    "background noise", "background laughter", "noise", "music", "silence",
    "inaudible", "blank_audio", "applause", "sighing", "sneezes", "sneezing",
    "audible breathing", "heavy breathing", "laughing softly", "clearing throat",
    "laughs softly", "laughs quietly", "laughing quietly", "laughs nervously",
    "chuckles softly", "giggles softly", "giggles quietly", "laughing sound",
)
_MARKERS = tuple(a + pad + s + pad + b for a, b in ("[]", "()", "**", "<>")
                 for pad in ("", " ") for s in _SOUNDS)
_MARKER_PREFIXES = {s[:i] for s in _MARKERS for i in range(1, len(s))}
_MAX_MARKER = max(map(len, _MARKERS))
_PAUSE = ",.;:!?…"
_START = ",;:!?…—"


def _skip(raw: str, i: int, final: bool) -> int | None:
    """Length of a non-speech token, 0 for text, None if still ambiguous."""
    if raw[i] in "[(<*":
        sample = raw[i:i + _MAX_MARKER].lower()
        if not final and sample in _MARKER_PREFIXES:
            return None
        if sample.startswith(_MARKERS):
            return next(len(t) for t in _MARKERS if sample.startswith(t))
    if raw[i] not in "UuEe":
        return 0
    if i and not (raw[i-1].isspace() or raw[i-1] in _START):
        # Live can attach a detached pause to the next word ("here .Um,").
        # Keep suffixes in identifiers such as "config.um" untouched.
        if raw[i-1] != "." or (i > 1 and not raw[i-2].isspace()):
            return 0
    end = _POSSIBLE.match(raw, i).end()
    if end == len(raw) and not final:
        return None
    if end < len(raw) and not (raw[end].isspace() or raw[end] in _PAUSE):
        return 0
    if raw[end:end+1] == ".":
        if end + 1 == len(raw) and not final:
            return None
        if raw[end+1:end+2].isalnum():  # um.py, erm.org
            return 0
    return end - i if _FILLER.fullmatch(raw, i, end) else 0


class LiveDictation:
    def __init__(self):
        self.raw = self.text = self._space = ""
        self._offset = 0
        self._skipping = ""
        self._comma = False

    def update(self, raw: str, *, final: bool = False) -> str:
        """Accept cumulative input. A provider revision must reach the extension
        so its prefix check can switch safely to clipboard delivery."""
        if not raw.startswith(self.raw):
            self.__init__()
        self.raw = raw
        i, out = self._offset, []
        while i < len(raw):
            c = raw[i]
            if c.isspace():
                if c == "\n":
                    self._space = "\n"
                elif not self._space:
                    self._space = " "
                i += 1
                continue
            n = _skip(raw, i, final)
            if n is None:
                break
            if n:
                self._skipping = "sound" if c in "[(<*" else "filler"
                self._comma = False
                # Adjacent speech chunks can sandwich a tag with no spaces.
                if not self._space and (out or self.text):
                    self._space = " "
                i += n
                continue
            i += 1
            if self._skipping and c in _PAUSE:
                # Keep sentence punctuation after a stage direction, e.g.
                # "I laughed [laughs]!" but not the pauses around "uh".
                last = out[-1] if out else self.text[-1:]
                if (self._skipping == "sound" and c in ".!?" and last
                        and last not in _PAUSE):
                    out.append(c)
                continue
            # Defer just a comma until the next token. If it's a hesitation,
            # "we could, uh, meet" can still become "we could meet".
            if self._comma:
                out.append(",")
                self._comma = False
            if c == ",":
                self._comma = True
                continue
            # Live sometimes attaches a pause to the following word (" ,we").
            # Put that space after the punctuation, never before it.
            if c not in _PAUSE:
                if self._space and (out or self.text):
                    out.append(self._space)
                self._space = ""
            self._skipping = ""
            out.append(c)
        if final and self._comma:
            out.append(",")
            self._comma = False
        self._offset = i
        if out:
            self.text += "".join(out)
        return self.text
