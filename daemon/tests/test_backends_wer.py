"""Normalised WER for the live STT corpus test (port of bench/stt_textnorm.py; the bench's
self-test cases run as pytest tests below).

norm WER (the stt-bench's primary metric) treats as equal on both sides: fillers, spoken
punctuation words, numbers as words or digits (Indian grouping, lakh/crore, times "10:30" /
"10.30", phone digits), currency symbols, contractions, ok/okay and compounds ("standup").
"""
from __future__ import annotations

import re
import unicodedata
from typing import Optional

# ----------------------------------------------------------------------------------------------
# Number words
# ----------------------------------------------------------------------------------------------
_UNITS = {
    "zero": 0, "oh": None, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
    "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14,
    "fifteen": 15, "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19,
}
_UNITS.pop("oh")   # "oh" is too ambiguous in dictation ("oh, and ...")
_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fourty": 40, "fifty": 50, "sixty": 60, "seventy": 70,
         "eighty": 80, "ninety": 90}
_SCALES = {"hundred": 100, "thousand": 1000, "lakh": 100_000, "lakhs": 100_000, "lac": 100_000,
           "crore": 10_000_000, "crores": 10_000_000, "million": 1_000_000, "billion": 1_000_000_000}
_ORD_UNITS = {
    "first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6, "seventh": 7, "eighth": 8,
    "ninth": 9, "tenth": 10, "eleventh": 11, "twelfth": 12, "thirteenth": 13, "fourteenth": 14,
    "fifteenth": 15, "sixteenth": 16, "seventeenth": 17, "eighteenth": 18, "nineteenth": 19,
}
_ORD_TENS = {"twentieth": 20, "thirtieth": 30, "fortieth": 40, "fiftieth": 50, "sixtieth": 60,
             "seventieth": 70, "eightieth": 80, "ninetieth": 90}

_FILLERS = {"um", "umm", "ummm", "uh", "uhh", "uhm", "er", "err", "erm", "ah", "ahh", "hmm", "hm", "mm",
            "mmm", "mhm", "eh"}
_SPOKEN_PUNCT_BIGRAMS = {("question", "mark"), ("exclamation", "mark"), ("exclamation", "point"),
                         ("new", "line"), ("new", "paragraph"), ("full", "stop")}
_SPOKEN_PUNCT_UNIGRAMS = {"comma", "period", "newline"}
_CURRENCY_SYMBOLS = {"₹": "rupees", "$": "dollars", "€": "euros", "£": "pounds", "rs": "rupees",
                     "inr": "rupees", "usd": "dollars"}
_CURRENCY_WORDS = {"rupee": "rupees", "rupees": "rupees", "dollar": "dollars", "dollars": "dollars",
                   "euro": "euros", "euros": "euros", "pound": "pounds", "pounds": "pounds"}

_CONTRACTIONS = [
    (r"\bcan't\b", "can not"), (r"\bcannot\b", "can not"), (r"\bwon't\b", "will not"),
    (r"\bshan't\b", "shall not"), (r"\bain't\b", "is not"), (r"\blet's\b", "let us"),
    (r"n't\b", " not"), (r"'re\b", " are"), (r"'ve\b", " have"), (r"'ll\b", " will"), (r"'d\b", " would"),
    (r"'m\b", " am"),
    (r"\b(it|what|that|there|here|he|she|who|where|how|this)'s\b", r"\1 is"),
]
_ALIASES = {"ok": "okay", "o.k.": "okay", "alright": "all right", "gonna": "going to", "wanna": "want to",
            "e-mail": "email", "mr": "mister", "dr": "doctor"}


def _clean(s: str) -> str:
    s = unicodedata.normalize("NFKC", s or "")
    s = s.replace("’", "'").replace("‘", "'").replace("`", "'").replace("“", '"').replace("”", '"')
    return s


def strict_tokens(s: str) -> list[str]:
    """Lowercase, punctuation stripped (hyphen/slash -> space, apostrophes dropped)."""
    s = _clean(s).lower()
    s = re.sub(r"[-/–—]", " ", s)
    s = re.sub(r"[^\w\s']", " ", s)
    s = s.replace("'", "")
    return s.split()


def _tokenize_lenient(s: str) -> list[str]:
    s = _clean(s).lower()
    for pat, rep in _CONTRACTIONS:
        s = re.sub(pat, rep, s)
    s = re.sub(r"\bo\.k\.", "okay", s)
    s = re.sub(r"\brs\.?(?=\s*\d)", " rs ", s)
    s = re.sub(r"(?<=\d),(?=\d)", "", s)                  # 12,500 / 1,20,000
    s = re.sub(r"(?<=\d):(?=\d)", " ", s)                 # 10:30 -> 10 30
    # Indian/British time style "10.30" (H.MM, not money/percent) -> 10 30
    s = re.sub(r"(?<![\d.₹$€£])\b([01]?\d|2[0-3])\.([0-5]\d)\b(?!\.\d)(?!\s*(?:%|percent))", r"\1 \2", s)
    s = re.sub(r"(\d)(st|nd|rd|th)\b", r"\1", s)          # 3rd -> 3
    s = re.sub(r"([₹$€£%])", r" \1 ", s)
    s = re.sub(r"(?<=\d)\.(?=\d)", "<DOT>", s)            # keep decimals
    s = re.sub(r"[-/–—]", " ", s)
    s = re.sub(r"[^\w\s'<>₹$€£%]", " ", s)
    s = s.replace("<dot>", ".").replace("<DOT>", ".")
    s = s.replace("'", "")
    return s.split()


def _is_num_tok(t: str) -> bool:
    return bool(re.fullmatch(r"\d+(\.\d+)?", t))


def _fmt_num(v: float) -> str:
    if abs(v - round(v)) < 1e-9:
        return str(int(round(v)))
    return ("%.6f" % v).rstrip("0").rstrip(".")


def _parse_numbers(toks: list[str]) -> list[str]:
    """Greedy conversion of number-word (and mixed digit/scale) runs into digit tokens."""
    out: list[str] = []
    i, n = 0, len(toks)
    while i < n:
        t = toks[i]
        if not (t in _UNITS or t in _TENS or t in _ORD_UNITS or t in _ORD_TENS or _is_num_tok(t)
                or (t in _SCALES and out and _is_num_tok(out[-1]) and False)):
            out.append(t); i += 1; continue
        # parse one number starting at i
        total, current = 0.0, 0.0
        last = None          # 'unit' | 'teen' | 'tens' | 'hundred' | 'scale' | 'digit'
        j = i
        consumed_any = False
        decimal_part: Optional[str] = None
        while j < n:
            w = toks[j]
            if w in _TENS and last in (None, "hundred", "scale") :
                current += _TENS[w]; last = "tens"; j += 1; consumed_any = True; continue
            if w in _UNITS and (last in (None, "hundred", "scale") or (last == "tens" and _UNITS[w] < 10)):
                v = _UNITS[w]
                if last == "tens" and v == 0:
                    break
                current += v; last = "teen" if v >= 10 else "unit"; j += 1; consumed_any = True
                if last == "unit" and w == "zero" and current == 0 and total == 0:
                    # a lone "zero" is its own number
                    break
                continue
            if w in _ORD_TENS and last in (None, "hundred", "scale"):
                current += _ORD_TENS[w]; j += 1; consumed_any = True; last = "ord"; break
            if w in _ORD_UNITS and (last in (None, "hundred", "scale") or (last == "tens" and _ORD_UNITS[w] < 10)):
                current += _ORD_UNITS[w]; j += 1; consumed_any = True; last = "ord"; break
            if _is_num_tok(w) and last in (None, "hundred", "scale"):
                if "." in w:
                    current += float(w); j += 1; consumed_any = True; last = "digit"; continue
                current += int(w); j += 1; consumed_any = True; last = "digit"; continue
            if w == "hundred" and consumed_any and last in ("unit", "teen", "tens", "digit") and current < 100:
                current *= 100; last = "hundred"; j += 1; continue
            if w in _SCALES and w != "hundred" and consumed_any and last in ("unit", "teen", "tens", "hundred", "digit"):
                total += current * _SCALES[w]; current = 0; last = "scale"; j += 1; continue
            if w == "and" and last in ("hundred", "scale") and j + 1 < n and (toks[j + 1] in _UNITS or toks[j + 1] in _TENS
                                                                            or toks[j + 1] in _ORD_UNITS or toks[j + 1] in _ORD_TENS):
                j += 1; continue
            if w == "point" and consumed_any and last in ("unit", "teen", "tens", "digit") and j + 1 < n:
                digs = []
                k = j + 1
                while k < n and toks[k] in _UNITS and _UNITS[toks[k]] < 10:
                    digs.append(str(_UNITS[toks[k]])); k += 1
                if k < n and _is_num_tok(toks[k]) and not digs:
                    digs.append(toks[k]); k += 1
                if digs:
                    decimal_part = "".join(digs); j = k
                break
            break
        if not consumed_any:
            out.append(t); i += 1; continue
        value = total + current
        s = _fmt_num(value)
        if decimal_part is not None:
            s = s.split(".")[0] + "." + decimal_part
        out.append(s)
        i = j
    return out


def _currency_and_percent(toks: list[str]) -> list[str]:
    out: list[str] = []
    i = 0
    while i < len(toks):
        t = toks[i]
        if t in _CURRENCY_SYMBOLS and i + 1 < len(toks) and _is_num_tok(toks[i + 1]):
            word = _CURRENCY_SYMBOLS[t]
            out.append(toks[i + 1])
            k = i + 2
            # keep a trailing scale word attached ("$5 million")
            if k < len(toks) and toks[k] in ("million", "billion", "lakh", "crore"):
                out.append(toks[k]); k += 1
            if k < len(toks) and _CURRENCY_WORDS.get(toks[k]) == word:
                k += 1
            out.append(word)
            i = k
            continue
        if t in ("₹", "$", "€", "£"):
            out.append(_CURRENCY_SYMBOLS[t]); i += 1; continue
        if t == "%":
            out.append("percent"); i += 1; continue
        if t in _CURRENCY_WORDS:
            out.append(_CURRENCY_WORDS[t]); i += 1; continue
        out.append(t); i += 1
    return out


def _join_digit_runs(toks: list[str]) -> list[str]:
    """'20 26' -> '2026', '10 30' -> '1030', '98765 43210' -> 10 single digits (>= 8 digits)."""
    out: list[str] = []
    run: list[str] = []

    def flush():
        if not run:
            return
        if len(run) == 1:
            joined = run[0]
        elif all(re.fullmatch(r"\d+", r) for r in run):
            joined = "".join(run)
        else:
            out.extend(run); run.clear(); return
        if re.fullmatch(r"\d{8,}", joined):
            out.extend(list(joined))
        else:
            out.append(joined)
        run.clear()

    for t in toks:
        if _is_num_tok(t):
            run.append(t)
        else:
            flush(); out.append(t)
    flush()
    return out


def lenient_tokens(s: str) -> list[str]:
    toks = _tokenize_lenient(s)
    toks = [_ALIASES.get(t, t) for t in toks]
    toks = " ".join(toks).split()
    toks = [t for t in toks if t not in _FILLERS]
    # spoken punctuation
    out, i = [], 0
    while i < len(toks):
        if i + 1 < len(toks) and (toks[i], toks[i + 1]) in _SPOKEN_PUNCT_BIGRAMS:
            i += 2; continue
        if toks[i] in _SPOKEN_PUNCT_UNIGRAMS:
            i += 1; continue
        out.append(toks[i]); i += 1
    toks = _parse_numbers(out)
    toks = _currency_and_percent(toks)
    toks = _join_digit_runs(toks)
    return toks


def harmonize_compounds(ref: list[str], hyp: list[str]) -> list[str]:
    """Split hyp tokens that equal two adjacent ref tokens joined, and join adjacent hyp tokens that
    equal one ref token ('standup' vs 'stand up', 'pipe wire' vs 'pipewire')."""
    ref_bigrams = {ref[k] + ref[k + 1]: (ref[k], ref[k + 1]) for k in range(len(ref) - 1)}
    ref_set = set(ref)
    out: list[str] = []
    i = 0
    while i < len(hyp):
        h = hyp[i]
        if h not in ref_set and h in ref_bigrams:
            out.extend(ref_bigrams[h]); i += 1; continue
        if i + 1 < len(hyp) and h not in ref_set and (h + hyp[i + 1]) in ref_set:
            out.append(h + hyp[i + 1]); i += 2; continue
        out.append(h); i += 1
    return out


# ----------------------------------------------------------------------------------------------
# Edit distance
# ----------------------------------------------------------------------------------------------
def _align(r: list, h: list) -> tuple[int, int, int]:
    n, m = len(r), len(h)
    # dp over rows, keep (cost, S, D, I) tuples
    prev = [(j, 0, 0, j) for j in range(m + 1)]
    for i in range(1, n + 1):
        cur = [(i, 0, i, 0)] + [None] * m
        for j in range(1, m + 1):
            if r[i - 1] == h[j - 1]:
                cand = [prev[j - 1]]
            else:
                c, s, d, ins = prev[j - 1]
                cand = [(c + 1, s + 1, d, ins)]
            c, s, d, ins = prev[j]
            cand.append((c + 1, s, d + 1, ins))
            c, s, d, ins = cur[j - 1]
            cand.append((c + 1, s, d, ins + 1))
            cur[j] = min(cand, key=lambda x: (x[0], x[1]))
        prev = cur
    _, S, D, I = prev[m]
    return S, D, I


def wer_detail(ref: str, hyp: str, mode: str = "norm") -> dict:
    if mode == "strict":
        r, h = strict_tokens(ref), strict_tokens(hyp)
    else:
        r, h = lenient_tokens(ref), lenient_tokens(hyp)
        h = harmonize_compounds(r, h)
    S, D, I = _align(r, h)
    n = max(len(r), 1)
    return {"wer": round((S + D + I) / n, 4), "sub": S, "del": D, "ins": I, "ref_words": len(r),
            "ref_tokens": " ".join(r), "hyp_tokens": " ".join(h)}


def cer(ref: str, hyp: str) -> float:
    r = lenient_tokens(ref)
    h = harmonize_compounds(r, lenient_tokens(hyp))
    rs, hs = list("".join(r)), list("".join(h))
    S, D, I = _align(rs, hs)
    return round((S + D + I) / max(len(rs), 1), 4)


# ============================================================================== self-tests (from the bench)
import pytest  # noqa: E402

SELF_TEST = [
    ("Okay, thanks!", "OK, thanks.", 0.0),
    ("Can you transfer twelve thousand five hundred rupees to the vendor by March third? The new quote is "
     "one thousand two hundred and ninety nine dollars, which is about three point five percent higher than last year.",
     "Can you transfer 12,500 rupees to the vendor by March 3rd? The new quote is $1,299, which is about 3.5% "
     "higher than last year.", 0.0),
    ("Can you transfer twelve thousand five hundred rupees to the vendor", "Can you transfer ₹12,500 to the vendor", 0.0),
    ("The flat costs forty five lakh rupees, the token amount of one lakh twenty thousand is due on the fifteenth "
     "of December, twenty twenty six, and my number is nine eight seven six five, four three two one zero.",
     "The flat costs 45 lakh rupees. The token amount of one lakh twenty thousand is due on the 15th of December "
     "2026, and my number is 9876543210.", 0.0),
    ("my number is nine eight seven six five, four three two one zero.", "my number is 98765 43210", 0.0),
    ("Do you think we can prepone the stand-up to ten thirty tomorrow", "Do you think we can prepone the standup to 10:30 tomorrow", 0.0),
    ("Hey Priya comma new line I've pushed the fix to the main branch period can you test it before lunch "
     "question mark new line thanks exclamation mark",
     "Hey Priya, I've pushed the fix to the main branch. Can you test it before lunch? Thanks!", 0.0),
    ("Hi Priya, I hope you're doing well.", "Hi Priya, I hope you are doing well.", 0.0),
    ("Um, so I was thinking, uh, we could, like, push the release",
     "So, I was thinking we could, like, push the release", 0.0),
    ("Let's meet at five, no wait, make it six", "Let's meet at 5. No, wait, make it 6", 0.0),
    ("I deployed GPT live transcribe on Azure", "I deployed GPT-Live-Transcribe on Azure", 0.0),
    ("the weekend I need three things", "the weekend I need 3 things", 0.0),
    ("prepone the stand-up to ten thirty tomorrow", "prepone the stand-up to 10.30 tomorrow", 0.0),
    ("about three point five percent higher", "about 3.5% higher", 0.0),
    ("Marian and Alex are meeting Priya", "Virion and Alex are meeting Priya", 1 / 6),
]


@pytest.mark.parametrize("ref,hyp,want", SELF_TEST)
def test_norm_wer_self_test(ref, hyp, want):
    assert abs(wer_detail(ref, hyp)["wer"] - want) < 1e-3     # wer is rounded to 4 places


def test_pooled_wer():
    rows = [wer_detail("a b c d e", "a b c d e"), wer_detail("the cat sat on the mat", "the cat sat on a mat")]
    errs = sum(r["sub"] + r["del"] + r["ins"] for r in rows)
    assert errs == 1 and sum(r["ref_words"] for r in rows) == 11
