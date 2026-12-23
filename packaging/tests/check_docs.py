"""Checks README.md and docs/TROUBLESHOOTING.md against the code they describe.

1. Every relative link points to a file that exists, and every #anchor to a heading in it.
2. Every text the docs quote as something Murmur shows ("the menu says "X"", "shows "X"", a heading
   that starts with a quoted message, "the menu says *X*") occurs in the extension or the daemon.

Run with:  python3 -I packaging/tests/check_docs.py [REPO]     (exit 1 on any problem)
"""
import re
import sys
from pathlib import Path

REPO = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2])
DOCS = [REPO / "README.md", REPO / "docs" / "TROUBLESHOOTING.md"]
SOURCES = sorted((REPO / "extension" / "murmur@local").glob("*.js")) + sorted((REPO / "daemon" / "murmur").glob("*.py"))

LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
QUOTED_UI = [
    re.compile(r"\b(?:says?|shows?)\s+\"([^\"]+)\""),        # the menu says "Secure field"
    re.compile(r"\b(?:says?|shows?)\s+\*([^*]+)\*"),          # its menu says *Focus changed — …*
    re.compile(r"^#{2,4}\s+\"([^\"]+)\"", re.M),              # ### "Didn't catch anything", or …
]


def norm(s: str) -> str:
    return s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')


def slug(heading: str) -> str:
    """GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens."""
    h = re.sub(r"[`*_]", "", heading.strip().lower())
    h = re.sub(r"[^\w\- ]", "", h)
    return h.replace(" ", "-")


def anchors(path: Path) -> set[str]:
    text = path.read_text(encoding="utf-8")
    text = re.sub(r"^```.*?^```", "", text, flags=re.S | re.M)  # no headings inside code blocks
    return {slug(m.group(1)) for m in re.finditer(r"^#{1,6}\s+(.+?)\s*$", text, re.M)}


problems = []
code = norm("\n".join(p.read_text(encoding="utf-8") for p in SOURCES))
for doc in DOCS:
    text = doc.read_text(encoding="utf-8")
    rel = doc.relative_to(REPO)
    prose = re.sub(r"^\s*```.*?^\s*```", "", text, flags=re.S | re.M)
    for m in LINK.finditer(prose):
        target = m.group(1)
        if re.match(r"[a-z]+:", target):
            continue  # https:, mailto:
        file_part, _, anchor = target.partition("#")
        dest = (doc.parent / file_part).resolve() if file_part else doc
        if not dest.exists():
            problems.append(f"{rel}: link to a missing file: {target}")
        elif anchor and dest.suffix == ".md" and anchor not in anchors(dest):
            problems.append(f"{rel}: link to a missing heading: {target}")
    for pattern in QUOTED_UI:
        for m in pattern.finditer(prose):
            shown = norm(m.group(1)).rstrip(".")
            if shown not in code:
                problems.append(f"{rel}: quotes {shown!r} as Murmur's text, but no extension or daemon source has it")

if problems:
    print("\n".join(problems))
    sys.exit(1)
print(f"docs OK: links and quoted UI texts in {', '.join(str(d.relative_to(REPO)) for d in DOCS)}")
