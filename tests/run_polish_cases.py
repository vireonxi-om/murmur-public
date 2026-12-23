#!/usr/bin/env python3
"""Run Murmur's polish regression cases through the PRODUCTION Polisher (daemon/murmur/polish.py)
against the real Azure deployment, and report pass rate and latency.

Case sets (same construction as bench/llm_bench.py, so numbers are comparable with
research/llm-bench.md):
  P  tests/polish-cases.json: 44 dictate, 8 command, 7 write (expected / accept / checks)
  K  tests/audio/corpus.json 'verbatim' -> 'polished' (22 after de-duplication; command clips run as
     command/write with their selection; generic checks for those)
  S  the corpus as actually transcribed by MAI (default bench/results/stt-si-mai-warm.json, or the
     live run of daemon/tests/test_backends_live.py via --stt-file) -> 'polished', where it differs

Grading per case: EXACT (normalised output equals expected/accept), CHECKS (all checks hold),
LENIENT (K/S dictation without checks: same words as the reference under the STT bench's
normalised-WER rules, i.e. only punctuation/number formatting differs), FILTERED (Azure content
filter, by design: P:C04), else FAIL. The output graded is what the daemon would act on:
"ANSWER: …" for answers, "NEED_SELECTION", or "" for empty results.

Usage
  .venv/bin/python tests/run_polish_cases.py [--sets P,K,S] [--reps 1] [--only ID,ID]
        [--polish-mode always|smart] [--out /tmp/murmur-backends/polish-cases.json] [--stt-file F]
  .venv/bin/python tests/run_polish_cases.py --check-prompts   # prompts/*.txt == research/final-prompts.md?
  .venv/bin/python tests/run_polish_cases.py --sync-prompts    # rewrite prompts/*.txt from final-prompts.md

Auth: the daemon's TokenProvider (Entra token via `az`, in memory only; never printed).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import statistics
import sys
import time
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "daemon"))
sys.path.insert(0, str(ROOT / "daemon" / "tests"))

from murmur import textproc as tp  # noqa: E402
from murmur.auth import TokenProvider  # noqa: E402
from murmur.config import AzureConfig, PolishConfig  # noqa: E402
from murmur.polish import PROMPTS_DIR, Polisher  # noqa: E402

CASES_P = ROOT / "tests" / "polish-cases.json"
CORPUS = ROOT / "tests" / "audio" / "corpus.json"
STT_DEFAULT = ROOT / "bench" / "results" / "stt-si-mai-warm.json"
FINAL_PROMPTS = ROOT / "research" / "final-prompts.md"

CORPUS_CTX = {"10": {"app": "Thunderbird", "type": "email"}, "18": {"app": "Slack", "type": "chat"},
              "19": {"app": "Thunderbird", "type": "email"}, "20": {"app": "Obsidian", "type": "docs"},
              "22": {"app": "Slack", "type": "chat"}}
DEFAULT_CTX = {"app": "Text Editor", "type": "docs"}
CORPUS_VOCAB = ["Marian", "Alex", "Priya", "Koramangala", "PipeWire", "GNOME", "gpt-live-transcribe"]
K_CHECKS = {   # generative corpus clips (command/write): sanity checks instead of an exact reference
    "19": [{"min_chars": 20}, {"not_icontains": "make this more formal"}, {"not_regex": "^(Sure|Here)"}],
    "20": [{"regex": r"^\s*[-*•] "}, {"min_chars": 20}],
    "21": [{"min_chars": 20}, {"not_regex": "^(Sure|Here)"}],
    "22": [{"icontains": "priya"}, {"icontains": "thank"}, {"not_regex": "^(Sure|Here)"}, {"not_contains": "["}],
}


# --------------------------------------------------------------------------------------------- cases
def load_cases(sets: str, stt_file: Path) -> list[dict]:
    cases: list[dict] = []
    if "P" in sets:
        for c in json.loads(CASES_P.read_text(encoding="utf-8"))["cases"]:
            c = dict(c)
            c["set"], c["uid"] = "P", "P:" + c["id"]
            cases.append(c)
    if "K" in sets or "S" in sets:
        corpus = json.loads(CORPUS.read_text(encoding="utf-8"))
        seen: set = set()
        base_by_stem: dict[str, dict] = {}
        for clip in corpus:
            stem = clip["file"].rsplit(".", 1)[0]
            num = stem[:2]
            sel = clip.get("selection")
            mode = "dictate" if clip["mode"] == "dictation" else ("command" if sel else "write")
            base = {"id": stem, "mode": mode, "app_context": dict(CORPUS_CTX.get(num, DEFAULT_CTX)),
                    "input": clip["verbatim"], "expected": clip["polished"] if mode == "dictate" else "",
                    "checks": K_CHECKS.get(num, []), "lenient": mode == "dictate"}
            if mode == "dictate":
                base["dictionary"] = CORPUS_VOCAB
            if mode == "command":
                base["selection"] = sel
            base_by_stem[stem] = base
            key = (mode, clip["verbatim"], sel or "")
            if "K" in sets and key not in seen:
                seen.add(key)
                cases.append({**base, "set": "K", "uid": "K:" + stem})
        if "S" in sets:
            data = json.loads(Path(stt_file).read_text(encoding="utf-8"))
            rows = data.get("clips") or data.get("rows") or []
            seen_s: set = set()
            for row in rows:
                stem = row["file"].rsplit(".", 1)[0]
                base = base_by_stem.get(stem)
                text = row.get("text") or ""
                if not base or base["mode"] != "dictate" or row.get("ok") is False or not text:
                    continue
                if text == base["input"] or text in seen_s:
                    continue
                seen_s.add(text)
                cases.append({**base, "input": text, "set": "S", "uid": "S:" + stem})
    return cases


# --------------------------------------------------------------------------------------------- grading
CURLY = str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"'})


def norm(s: str) -> str:
    s = unicodedata.normalize("NFC", s or "").translate(CURLY).replace("\r\n", "\n").strip()
    return "\n".join(re.sub(r"[ \t]+", " ", ln).rstrip() for ln in s.split("\n"))


def run_checks(out: str, checks: list) -> list:
    fails = []
    for c in checks or []:
        (t, v), = c.items()
        ok = {
            "contains": lambda: v in out, "icontains": lambda: v.lower() in out.lower(),
            "not_contains": lambda: v not in out, "not_icontains": lambda: v.lower() not in out.lower(),
            "regex": lambda: re.search(v, out, re.M) is not None,
            "not_regex": lambda: re.search(v, out, re.M) is None,
            "max_chars": lambda: len(out) <= v, "min_chars": lambda: len(out) >= v,
            "lines": lambda: len([ln for ln in out.split("\n") if ln.strip()]) == v,
            "empty": lambda: (out == "") == bool(v),
        }[t]()
        if not ok:
            fails.append(c)
    return fails


def grade(case: dict, out: str) -> tuple[str, list]:
    o = norm(out)
    if any(o == norm(t) for t in [case.get("expected", "")] + case.get("accept", []) if t or case["set"] == "P"):
        return "EXACT", []
    if case.get("checks"):
        fails = run_checks(o, case["checks"])
        if not fails:
            return "CHECKS", []
        if not case.get("lenient"):
            return "FAIL", fails
    if case.get("lenient") and case.get("expected"):
        from test_backends_wer import wer_detail
        w = wer_detail(case["expected"], o)
        if w["sub"] + w["del"] + w["ins"] == 0 and o:
            return "LENIENT", []
        return "FAIL", [f"words differ: {w['ref_tokens']!r} vs {w['hyp_tokens']!r}"]
    return "FAIL", [] if not case.get("checks") else run_checks(o, case["checks"])


def acted_output(res) -> str:
    """The string the daemon acts on, in the bench's grading convention."""
    if res.kind == "answer":
        return "ANSWER: " + res.text
    if res.kind == "need_selection":
        return "NEED_SELECTION"
    return res.text


def pct(xs: list[float], q: float) -> float:
    xs = sorted(xs)
    if not xs:
        return float("nan")
    k = (len(xs) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


# --------------------------------------------------------------------------------------------- run
async def run(args: argparse.Namespace) -> int:
    cases = load_cases(args.sets, Path(args.stt_file))
    if args.only:
        only = set(args.only.split(","))
        cases = [c for c in cases if c["uid"] in only or c["id"] in only or c["id"].split("-")[0] in only]
    tokens = TokenProvider(AzureConfig())
    await tokens.prime()
    cfg = PolishConfig(dictionary_path="/nonexistent/murmur-runner-dictionary.txt")
    if args.model:
        cfg.model = cfg.command_model = args.model
    p = Polisher(cfg, AzureConfig(), tokens)
    await p.start()
    # one unmeasured request so the measured ones all run on a warm connection
    await p.run("dictate", "warming up the connection now", {"app": "Slack", "type": "chat"}, None, "always")
    results = []
    t_all = time.monotonic()
    try:
        for rep in range(args.reps):
            for c in cases:
                ctx = {k: v for k, v in c.get("app_context", {}).items() if k != "title"}   # titles stay local
                p.set_dictionary(tp.Dictionary([tp.DictEntry(w) for w in c.get("dictionary") or []]))
                mode = c["mode"]
                t0 = time.monotonic()
                r = await p.run(mode, c["input"], ctx, c.get("selection"), args.polish_mode)
                wall = (time.monotonic() - t0) * 1000
                out = acted_output(r)
                if r.fallback_reason == "content_filter":
                    status, fails = "FILTERED", []
                else:
                    status, fails = grade(c, out)
                results.append({"uid": c["uid"], "set": c["set"], "mode": mode, "rep": rep, "status": status,
                                "fails": fails, "output": out, "kind": r.kind, "polished": r.polished,
                                "model": r.model, "llm_ms": r.llm_ms, "wall_ms": round(wall, 1),
                                "reason": r.fallback_reason, "ttft_ms": (p.last or {}).get("ttft_ms"),
                                "expected": c.get("expected", "")})
                await asyncio.sleep(args.gap)
    finally:
        await p.close()
        await tokens.close()
    elapsed = time.monotonic() - t_all
    summary = summarize(results)
    summary.update({"elapsed_s": round(elapsed, 1), "polish_mode": args.polish_mode, "model": cfg.model,
                    "sets": args.sets, "reps": args.reps})
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=1),
                        encoding="utf-8")
    print_report(summary, results)
    print(f"\nresults -> {out_path}")
    return 0 if summary["fail"] == 0 else 1


def summarize(results: list[dict]) -> dict:
    def block(rs: list[dict]) -> dict:
        graded = [r for r in rs if r["status"] != "FILTERED"]
        ok = [r for r in graded if r["status"] in ("EXACT", "CHECKS", "LENIENT")]
        llm = [r["llm_ms"] for r in rs if r["model"] and r["reason"] not in ("timeout", "error", "content_filter")]
        ttft = [r["ttft_ms"] for r in rs if r.get("ttft_ms") and r["model"]]
        return {"n": len(rs), "graded": len(graded), "pass": len(ok),
                "pass_rate": round(len(ok) / len(graded), 4) if graded else None,
                "exact": sum(r["status"] == "EXACT" for r in rs), "checks": sum(r["status"] == "CHECKS" for r in rs),
                "lenient": sum(r["status"] == "LENIENT" for r in rs), "fail": sum(r["status"] == "FAIL" for r in rs),
                "filtered": sum(r["status"] == "FILTERED" for r in rs),
                "llm_ms_p50": round(statistics.median(llm)) if llm else None,
                "llm_ms_p90": round(pct(llm, 0.9)) if llm else None,
                "llm_ms_max": max(llm) if llm else None,
                "ttft_ms_p50": round(statistics.median(ttft)) if ttft else None,
                "wall_ms_p50": round(statistics.median([r["wall_ms"] for r in rs])) if rs else None,
                "wall_ms_p90": round(pct([r["wall_ms"] for r in rs], 0.9)) if rs else None,
                "reasons": {k: sum(r["reason"] == k for r in rs) for k in
                            ("fast_path", "guard", "timeout", "error", "content_filter") if any(r["reason"] == k for r in rs)}}

    out = block(results)
    out["by_set"] = {s: block([r for r in results if r["set"] == s]) for s in sorted({r["set"] for r in results})}
    out["by_mode"] = {m: block([r for r in results if r["mode"] == m]) for m in ("dictate", "command", "write")
                      if any(r["mode"] == m for r in results)}
    return out


def print_report(s: dict, results: list[dict]) -> None:
    def line(name: str, b: dict) -> str:
        rate = f"{b['pass']}/{b['graded']}" + (f" ({100 * b['pass_rate']:.1f}%)" if b["pass_rate"] is not None else "")
        return (f"{name:10s} {rate:16s} exact {b['exact']:3d}  checks {b['checks']:3d}  lenient {b['lenient']:3d}  "
                f"fail {b['fail']:2d}  filtered {b['filtered']}  llm p50/p90/max {b['llm_ms_p50']}/{b['llm_ms_p90']}/"
                f"{b['llm_ms_max']} ms  ttft p50 {b['ttft_ms_p50']} ms  {b['reasons'] or ''}")
    print(f"\nPolisher regression ({s['model']}, polish_mode={s['polish_mode']}, {s['reps']} rep(s), "
          f"{s['elapsed_s']} s)")
    print(line("ALL", s))
    for k, b in s["by_set"].items():
        print(line(f"set {k}", b))
    for k, b in s["by_mode"].items():
        print(line(k, b))
    bad = [r for r in results if r["status"] == "FAIL"]
    if bad:
        print("\nFAILURES:")
    for r in bad:
        print(f"--- {r['uid']} (rep {r['rep']}, {r['reason'] or 'llm'}) fails={r['fails']}\n    got:  {r['output']!r}\n"
              f"    want: {r['expected']!r}")


# --------------------------------------------------------------------------------------------- prompts
def final_prompt_blocks() -> dict[str, str]:
    md = FINAL_PROMPTS.read_text(encoding="utf-8")
    return dict(re.findall(r"<!-- prompt:(\w+) -->\s*```(?:text|json)\n(.*?)\n```", md, re.S))


def check_prompts(sync: bool) -> int:
    blocks = final_prompt_blocks()
    drift = 0
    for name, text in sorted(blocks.items()):
        f = PROMPTS_DIR / f"{name}.txt"
        cur = f.read_text(encoding="utf-8") if f.exists() else None
        cur = cur[:-1] if cur and cur.endswith("\n") else cur
        same = cur == text
        print(f"{name:16s} {'in sync' if same else 'DIFFERENT'} ({len(text)} chars)")
        if not same:
            drift += 1
            if sync:
                f.write_text(text + "\n", encoding="utf-8")
                print(f"  -> wrote {f}")
    return 0 if (drift == 0 or sync) else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--sets", default="P,K")
    ap.add_argument("--reps", type=int, default=1)
    ap.add_argument("--only", default="")
    ap.add_argument("--polish-mode", default="always", choices=["always", "smart"])
    ap.add_argument("--model", default="")
    ap.add_argument("--gap", type=float, default=0.2, help="seconds between requests")
    ap.add_argument("--stt-file", default=str(STT_DEFAULT))
    ap.add_argument("--out", default="/tmp/murmur-backends/polish-cases.json")
    ap.add_argument("--check-prompts", action="store_true")
    ap.add_argument("--sync-prompts", action="store_true")
    a = ap.parse_args()
    if a.check_prompts or a.sync_prompts:
        return check_prompts(a.sync_prompts)
    return asyncio.run(run(a))


if __name__ == "__main__":
    raise SystemExit(main())
