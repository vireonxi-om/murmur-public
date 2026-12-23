"""murmurd: the Murmur dictation daemon (D-Bus service io.murmur.Daemon).

Modules (docs/DAEMON-INTERNALS.md §A):
  config   dataclasses + TOML loading            (core)
  auth     TokenProvider: Entra token via az CLI  (core)
  audio    AudioCapture: GStreamer mic / file     (core)
  service  D-Bus API + session state machine      (core)
  history  ~/.local/share/murmur/history.jsonl     (core)
  stt, polish, textproc, prompts/                 (backends)
"""

__version__ = "0.1.0"
