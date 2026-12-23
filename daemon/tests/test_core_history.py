"""history.py: jsonl store, 0600/0700, trimming to 500, GetHistory payload."""
import datetime as dt
import json
import os
import stat

from murmur.history import History, PUBLIC_KEYS


def entry(i, **kw):
    e = {"session": f"s{i}", "mode": "dictate", "app": "org.gnome.Ptyxis.desktop", "kind": "insert",
         "raw": f"raw {i}", "text": f"Text {i}.", "total_ms": 800 + i}
    e.update(kw)
    return e


def test_append_load_and_permissions(tmp_path):
    path = tmp_path / "share" / "murmur" / "history.jsonl"
    h = History(path)
    h.append(entry(1))
    h.append(entry(2))
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(path.parent).st_mode) == 0o700
    lines = path.read_text().splitlines()
    assert len(lines) == 2 and json.loads(lines[1])["session"] == "s2"
    ts = json.loads(lines[0])["ts"]
    assert dt.datetime.fromisoformat(ts).tzinfo is not None      # ISO 8601 with offset
    h2 = History(path)
    h2.load()
    assert [e["session"] for e in h2.recent()] == ["s2", "s1"]   # newest first


def test_get_history_payload(tmp_path):
    h = History(tmp_path / "h.jsonl")
    for i in range(5):
        h.append(entry(i, stt_model="m", polished=True))
    items = json.loads(h.to_json(3))
    assert [x["text"] for x in items] == ["Text 4.", "Text 3.", "Text 2."]
    assert all(set(x) == set(PUBLIC_KEYS) for x in items)
    assert items[0]["total_ms"] == 804 and isinstance(items[0]["total_ms"], int)
    assert len(json.loads(h.to_json(0))) == 5


def test_trims_to_max_entries(tmp_path):
    path = tmp_path / "h.jsonl"
    h = History(path, max_entries=20)
    for i in range(100):
        h.append(entry(i))
    assert len(h) == 20
    lines = path.read_text().splitlines()
    assert len(lines) <= 20 + 50
    h2 = History(path, max_entries=20)
    h2.load()
    assert [e["session"] for e in h2.recent()][:3] == ["s99", "s98", "s97"]
    assert len(h2) == 20


def test_default_limit_is_500(tmp_path):
    path = tmp_path / "h.jsonl"
    h = History(path)
    for i in range(560):
        h.append(entry(i))
    assert len(h) == 500
    assert len(path.read_text().splitlines()) <= 550
    assert json.loads(h.to_json(1))[0]["text"] == "Text 559."


def test_update_and_corrupt_lines(tmp_path):
    path = tmp_path / "h.jsonl"
    path.write_text('{"session": "old", "text": "x"}\nnot json\n\n[1,2]\n')
    os.chmod(path, 0o644)
    h = History(path)
    h.load()
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600            # tightened on load
    assert len(h) == 1
    h.append(entry(1))
    assert h.update("s1", pasted=True, paste_ms=12)
    assert not h.update("missing", pasted=False)
    saved = [json.loads(l) for l in path.read_text().splitlines()]
    assert saved[-1]["paste_ms"] == 12 and saved[0]["session"] == "old"


def test_write_failure_is_not_fatal(tmp_path):
    ro = tmp_path / "ro"
    ro.mkdir()
    os.chmod(ro, 0o500)
    try:
        h = History(ro / "sub" / "h.jsonl")
        h.append(entry(1))                    # cannot create the directory: logged, kept in memory
        assert len(h) == 1
    finally:
        os.chmod(ro, 0o700)
