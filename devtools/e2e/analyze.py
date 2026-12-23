#!/usr/bin/env python3
"""Analyse an E2E run (devtools/e2e/run-e2e.sh): text quality vs tests/audio/corpus.json, latency
(release -> text in the app, release -> Result, STT/LLM split from Result.meta), CPU, checks.

    analyze.py OUT_DIR [--corpus tests/audio/corpus.json] [--publish-shots research/ui-screenshots]

Writes OUT_DIR/e2e-summary.json and OUT_DIR/e2e-summary.md; with --publish-shots also copies
OUT_DIR/shots/*.png there and composes <prefix>-sheet.png (4x nearest-neighbour, labelled).
Similarity = difflib ratio of the normalised texts (NFKC, straight quotes/dashes, whitespace
collapsed, casefolded); WER = word edit distance (punctuation ignored) / reference words.
"""
import argparse
import difflib
import json
import math
import os
import re
import shutil
import sys
import unicodedata

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--corpus", default=os.path.join(os.path.dirname(__file__), "..", "..", "tests", "audio", "corpus.json"))
ap.add_argument("--publish-shots", default=None)
ARGS = ap.parse_args()

OUT = os.path.abspath(ARGS.out)
res = json.load(open(os.path.join(OUT, "e2e-results.json"), encoding="utf-8"))
corpus = {e["file"].removesuffix(".wav"): e for e in json.load(open(ARGS.corpus, encoding="utf-8"))}


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", s or "")
    for a, b in (("\u2019", "'"), ("\u2018", "'"), ("\u201c", '"'), ("\u201d", '"'), ("\u2014", "-"), ("\u2013", "-")):
        s = s.replace(a, b)
    return re.sub(r"\s+", " ", s).strip().casefold()


def words(s: str) -> list[str]:
    return re.findall(r"[\w₹$%]+(?:['.,:][\w%]+)*", norm(s))


def tokens(s: str) -> list[str]:
    return re.findall(r"[\w₹$%]+(?:['.,:][\w%]+)*|[^\w\s]", unicodedata.normalize("NFKC", s or "").replace("\u2019", "'"))


def wer(ref: str, hyp: str) -> float:
    r, h = words(ref), words(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = d[j]
            d[j] = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev = cur
    return d[len(h)] / max(1, len(r))


def diffs(ref: str, hyp: str) -> list[str]:
    a, b = tokens(ref), tokens(hyp)
    out = []
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if op == "equal":
            continue
        x, y = " ".join(a[i1:i2]), " ".join(b[j1:j2])
        out.append({"replace": f"'{x}' -> '{y}'", "delete": f"-'{x}'", "insert": f"+'{y}'"}[op])
    return out


def terminal_safe(t: str) -> str:
    t = re.sub(r"\r\n?", "\n", t)
    t = re.sub(r"^\n+|\n+$", "", t)
    t = re.sub(r"[ \t]*\n+[ \t]*", " ", t)
    return t.replace("\t", " ")


def pct(values: list[float], p: float, nd: int = 1):
    v = sorted(x for x in values if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x))
    if not v:
        return None
    k = max(1, math.ceil(p / 100 * len(v)))     # nearest rank
    return round(v[k - 1], nd)


def stats(values, nd: int = 1):
    v = [x for x in values if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)]
    if not v:
        return {"n": 0}
    return {"n": len(v), "min": round(min(v), nd), "p50": pct(v, 50, nd), "p90": pct(v, 90, nd), "max": round(max(v), nd),
            "mean": round(sum(v) / len(v), nd)}


sessions = res.get("sessions", [])
rows = []
for s in sessions:
    c = corpus.get(s["clip"], {})
    got = s.get("result_text") or ""
    if s["kind"] == "dictate":
        ref = c.get("polished", "")
        if s.get("terminal"):
            ref = terminal_safe(ref)
            got = s.get("expected_insert") or got
    else:
        ref = c.get("expected_example") or ""
    meta = s.get("meta") or {}
    rows.append({
        "label": s["label"], "kind": s["kind"], "clip": s["clip"], "target": s["target"],
        "outcome": s.get("outcome"), "text_ok": s.get("text_ok"), "insert_method": s.get("insert_method"),
        "hold_ms": s.get("hold_ms"), "arm_ms": s.get("arm_ms"), "begin_ms": s.get("begin_ms"),
        "finish_after_release_ms": s.get("finish_after_release_ms"),
        "release_to_result_ms": s.get("result_after_release_ms"), "release_to_text_ms": s.get("release_to_text_ms"),
        "result_to_text_ms": s.get("result_to_text_ms"), "text_time_source": s.get("text_time_source"),
        "stt_final_ms": meta.get("stt_final_ms"), "llm_ms": meta.get("llm_ms"), "total_ms": meta.get("total_ms"),
        "audio_ms": meta.get("audio_ms"), "polished": meta.get("polished"), "stt_model": meta.get("stt_model"),
        "llm_model": meta.get("llm_model"), "mode": meta.get("mode"), "raw": meta.get("raw"),
        "text": got, "reference": ref,
        # autojunk=False: difflib's junk heuristic distorts the ratio for texts of 200+ characters
        "similarity": round(difflib.SequenceMatcher(None, norm(ref), norm(got), autojunk=False).ratio(), 3)
        if ref and s.get("outcome") == "Result" else None,
        "wer": round(wer(ref, got), 3) if ref and s.get("outcome") == "Result" else None,
        "raw_wer_vs_verbatim": round(wer(c.get("verbatim", ""), meta.get("raw", "")), 3) if meta.get("raw") and s["kind"] == "dictate" else None,
        "differences": diffs(ref, got) if ref else [],
        "error": s.get("error"), "pasted": s.get("pasted"), "clipboard_is_sentinel": s.get("clipboard_is_sentinel"),
        "newline_in_pty": s.get("newline_in_pty"), "levels": s.get("levels"), "partials": s.get("partials"),
        "live_after_arm_ms": s.get("live_after_arm_ms"), "cpu_listening": s.get("cpu_listening"),
        "cpu_processing": s.get("cpu_processing"), "with_screenshots": s.get("with_screenshots"), "ui": s.get("ui"),
    })

dict_rows = [r for r in rows if r["kind"] == "dictate" and r["release_to_text_ms"] is not None]
lat = {
    "release_to_text_ms": stats([r["release_to_text_ms"] for r in dict_rows]),
    "release_to_result_ms": stats([r["release_to_result_ms"] for r in dict_rows]),
    "result_to_text_ms": stats([r["result_to_text_ms"] for r in dict_rows]),
    "stt_final_ms": stats([r["stt_final_ms"] for r in dict_rows]),
    "llm_ms": stats([r["llm_ms"] for r in dict_rows]),
    "daemon_total_ms": stats([r["total_ms"] for r in dict_rows]),
    "finish_after_release_ms": stats([r["finish_after_release_ms"] for r in dict_rows]),
    "by_target": {t: stats([r["release_to_text_ms"] for r in dict_rows if r["target"] == t])
                  for t in sorted({r["target"] for r in dict_rows})},
    "result_to_text_by_target": {t: stats([r["result_to_text_ms"] for r in dict_rows if r["target"] == t])
                                 for t in sorted({r["target"] for r in dict_rows})},
    "polished_only": stats([r["release_to_text_ms"] for r in dict_rows if r["polished"]]),
    "fast_path_only": stats([r["release_to_text_ms"] for r in dict_rows if r["polished"] is False]),
}
quality = {
    "similarity": stats([r["similarity"] for r in rows if r["kind"] == "dictate" and r["similarity"] is not None], 3),
    "wer": stats([r["wer"] for r in rows if r["kind"] == "dictate" and r["wer"] is not None], 3),
    "raw_wer_vs_verbatim": stats([r["raw_wer_vs_verbatim"] for r in rows if r["raw_wer_vs_verbatim"] is not None], 3),
    "exact_after_normalisation": sum(1 for r in rows if r["kind"] == "dictate" and r["similarity"] == 1.0),
    "dictations": sum(1 for r in rows if r["kind"] == "dictate" and r["outcome"] == "Result"),
}
cpu_rows = [r for r in rows if r["cpu_listening"] and not r["with_screenshots"]]
cpu = {
    "listening_shell_cpu_pct": stats([r["cpu_listening"]["shell_cpu_pct"] for r in cpu_rows]),
    "listening_shell_main_thread_pct": stats([r["cpu_listening"]["shell_main_thread_pct"] for r in cpu_rows]),
    "listening_daemon_cpu_pct": stats([r["cpu_listening"]["daemon_cpu_pct"] for r in cpu_rows]),
    "listening_window_ms": stats([r["cpu_listening"]["wall_ms"] for r in cpu_rows]),
    "processing_shell_main_thread_pct": stats([r["cpu_processing"]["shell_main_thread_pct"] for r in rows if r["cpu_processing"]]),
    "idle": (res.get("tests", {}).get("cpu_idle", {}).get("data", {}) or {}).get("idle"),
    "level_hz_listening": stats([(r["levels"] or {}).get("hz_listening") for r in rows]),
    "set_level_calls": stats([(r["levels"] or {}).get("set_level_calls") for r in rows]),
    "long_windows": [{"label": r["label"], **r["cpu_listening"]} for r in cpu_rows if r["cpu_listening"]["wall_ms"] >= 8000],
}
tests = {k: {"verdict": v["verdict"], "passed": sum(c["ok"] for c in v["checks"]), "checks": len(v["checks"]),
             "failed": [c for c in v["checks"] if not c["ok"]], "ms": v["ms"], "data": v.get("data", {})}
         for k, v in res.get("tests", {}).items()}
harness = {}
try:
    harness = json.load(open(os.path.join(OUT, "harness.json"), encoding="utf-8"))
except OSError:
    pass
sup = [json.loads(line) for line in open(os.path.join(OUT, "sup.jsonl"), encoding="utf-8") if line.strip()] \
    if os.path.exists(os.path.join(OUT, "sup.jsonl")) else []
summary = {
    "out": OUT, "summary": res.get("summary"), "setup": res.get("setup"), "fatal": res.get("fatal"),
    "latency": lat, "quality": quality, "cpu": cpu, "tests": tests, "rows": rows,
    "daemon_starts": res.get("daemon_starts"), "shots": res.get("shots"),
    "supervisor": [e for e in sup if e.get("ev") in ("spawned", "signalled", "exited", "refused")],
    "harness": {k: harness.get(k) for k in ("end_reason", "exit_code", "size", "foreign_shells", "leftovers_swept", "total_ms")},
}
json.dump(summary, open(os.path.join(OUT, "e2e-summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)


# ------------------------------------------------------------------------------ markdown
def f(x, nd=0):
    if x is None:
        return "–"
    if isinstance(x, float):
        return f"{x:.{nd}f}"
    return str(x)


def esc(s: str) -> str:
    return (s or "").replace("|", "\\|").replace("\n", "⏎")


md = []
sm = res.get("summary") or {}
md.append(f"Run: `{OUT}` · tests {sm.get('passed')}/{sm.get('tests')} · checks {sm.get('checks_passed')}/{sm.get('checks')} · "
          f"{sm.get('total_ms')} ms · harness {harness.get('end_reason')} · size {harness.get('size')} · "
          f"foreign shells {[x.get('verdict') for x in harness.get('foreign_shells') or []]} · leftovers {harness.get('leftovers_swept')}")
md.append("")
md.append("| test | verdict | checks | ms |")
md.append("|---|---|---|---|")
for k, v in tests.items():
    md.append(f"| {k} | {v['verdict']} | {v['passed']}/{v['checks']} | {v['ms']} |")
md.append("")
fails = [(k, c) for k, v in tests.items() for c in v["failed"]]
if fails:
    md.append("Failed checks:")
    for k, c in fails:
        detail = {x: y for x, y in c.items() if x not in ("name", "ok")}
        md.append(f"- `{k}` {c['name']}: `{json.dumps(detail, ensure_ascii=False)[:400]}`")
    md.append("")
md.append("| session | rel→text ms | rel→Result | Result→text | STT final | LLM | daemon total | polished | sim | WER | insert | differences vs corpus |")
md.append("|---|---|---|---|---|---|---|---|---|---|---|---|")
for r in rows:
    d = "; ".join(r["differences"][:6]) + (" …" if len(r["differences"]) > 6 else "")
    md.append(f"| {r['label']} | {f(r['release_to_text_ms'])} | {f(r['release_to_result_ms'])} | {f(r['result_to_text_ms'], 1)} | "
              f"{f(r['stt_final_ms'])} | {f(r['llm_ms'])} | {f(r['total_ms'])} | {f(r['polished'])} | {f(r['similarity'], 3)} | "
              f"{f(r['wer'], 3)} | {r['insert_method'] or r['outcome']} | {esc(d) if d else '='} |")
md.append("")
md.append("Texts (inserted / reference):")
for r in rows:
    md.append(f"- **{r['label']}**: `{esc(r['text'])}`" + (f"  \n  ref: `{esc(r['reference'])}`" if r['reference'] else "")
              + (f"  \n  raw: `{esc(r['raw'] or '')}`" if r.get("raw") else ""))
md.append("")
md.append("Latency (dictations): " + json.dumps(lat, ensure_ascii=False))
md.append("")
md.append("Quality: " + json.dumps(quality, ensure_ascii=False))
md.append("")
md.append("CPU: " + json.dumps(cpu, ensure_ascii=False))
md.append("")
md.append("Daemon starts: " + json.dumps([{k: v for k, v in d.items() if k != "status"} for d in res.get("daemon_starts") or []]))
open(os.path.join(OUT, "e2e-summary.md"), "w", encoding="utf-8").write("\n".join(md) + "\n")
print("\n".join(md[:3 + len(tests) + 2]))
print(f"latency release->text: {lat['release_to_text_ms']}")
print(f"by target: {lat['by_target']}")
print(f"quality: {quality}")
print(f"cpu listening shell: {cpu['listening_shell_cpu_pct']} main: {cpu['listening_shell_main_thread_pct']} idle: {cpu['idle']}")
for k, c in fails:
    print(f"FAILED {k}: {c['name']}")

# ------------------------------------------------------------------------------ shots
if ARGS.publish_shots:
    from PIL import Image, ImageDraw
    dst = os.path.abspath(ARGS.publish_shots)
    os.makedirs(dst, exist_ok=True)
    shots = [s for s in (res.get("shots") or []) if os.path.exists(s["path"])]
    for s in shots:
        shutil.copy2(s["path"], os.path.join(dst, os.path.basename(s["path"])))
    crops = [s for s in shots if s["rect"][2] < 1000]
    if crops:
        scale = 4
        imgs = [Image.open(s["path"]).convert("RGBA") for s in crops]
        w = max(i.width for i in imgs) * scale
        label_h = 22
        h = sum(i.height * scale + label_h + 8 for i in imgs) + 8
        sheet = Image.new("RGBA", (w + 16, h), (24, 24, 28, 255))
        dr = ImageDraw.Draw(sheet)
        y = 8
        for s, im in zip(crops, imgs):
            dr.text((8, y + 4), f"{os.path.basename(s['path'])}  state={s.get('state')} mode={s.get('mode')} "
                                f"capsule_w={round(s.get('capsule_w') or 0, 1)} level={s.get('last_level')}",
                    fill=(230, 230, 235, 255))
            y += label_h
            sheet.paste(im.resize((im.width * scale, im.height * scale), Image.NEAREST), (8, y))
            y += im.height * scale + 8
        prefix = os.path.commonprefix([os.path.basename(s["path"]) for s in shots]).rstrip("-") or "e2e"
        sheet.save(os.path.join(dst, f"{prefix}-sheet.png"))
        print(f"published {len(shots)} shots + {prefix}-sheet.png to {dst}")
