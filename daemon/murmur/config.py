"""Configuration: dataclasses + TOML loading (docs/DAEMON-INTERNALS.md §B).

File: ``~/.config/murmur/config.toml`` (``$XDG_CONFIG_HOME`` respected; ``$MURMUR_CONFIG``
overrides the path). Every key is optional; unknown keys are logged and ignored, values of the
wrong type are logged and replaced by the default, so a typo never stops the daemon.

    [azure]
    resource_host = "example-southindia"   # or <name>.{openai,services.ai,cognitiveservices}.azure.com;
                                  # anything else is rejected: no Azure request is sent (azure_account())
    auth = "entra"                # or "key" (key read from env MURMUR_AZURE_KEY, never from the file)
    [stt]
    model = "MAI-Transcribe-2-Streaming"
    [polish]
    model = "gpt-5.6-luna"
    dictionary_path = ""          # "" = dictionary.txt next to config.toml (resolve_dictionary_path())
    [audio]
    source = ""                   # "" = default PipeWire source; "file:/path.wav" = test source

Environment overrides (handy for tests and systemd drop-ins):
    MURMUR_CONFIG        path of the TOML file
    MURMUR_AUDIO_SOURCE  -> audio.source
    MURMUR_AZURE_AUTH    -> azure.auth
"""
from __future__ import annotations

import dataclasses
import logging
import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

log = logging.getLogger("murmur.config")


@dataclass
class AzureConfig:
    # a bare Azure resource name, or <name>.{openai,services.ai,cognitiveservices}.azure.{com,us,cn};
    # anything else is rejected (see azure_account(): credentials are never sent to other hosts)
    resource_host: str = "example-southindia"
    auth: str = "entra"                                  # "entra" | "key" (key from env MURMUR_AZURE_KEY)


@dataclass
class SttConfig:
    model: str = "MAI-Transcribe-2-Streaming"
    language: str = "en"
    fallback_model: str = "gpt-live-transcribe"          # realtime transcription on /openai/v1/realtime
    fallback_http_model: str = "gpt-4o-mini-transcribe"  # deployments route + api-version
    ping_s: float = 20.0
    rotate_before_expiry_s: float = 300.0
    live_typing: bool = False  # Stream text directly, reserving the LLM for commands.
    clean_dictation: bool = True  # Live dictation only. False preserves the raw transcript.


@dataclass
class PolishConfig:
    model: str = "gpt-5.6-luna"
    fallback_model: str = ""
    command_model: str = "gpt-5.6-luna"
    first_token_timeout_s: float = 1.5
    total_timeout_s: float = 3.0          # dictation budget for short text; it grows with the length
    dictionary_path: str = ""             # "" = <config dir>/dictionary.txt (XDG_CONFIG_HOME respected)


@dataclass
class AudioConfig:
    source: str = ""            # "" = default PipeWire source; "file:/path.wav" = test source (real-time pace)
    preroll_ms: int = 500
    max_session_s: int = 900


@dataclass
class Config:
    azure: AzureConfig = field(default_factory=AzureConfig)
    stt: SttConfig = field(default_factory=SttConfig)
    polish: PolishConfig = field(default_factory=PolishConfig)
    audio: AudioConfig = field(default_factory=AudioConfig)


_SECTIONS: dict[str, type] = {
    "azure": AzureConfig,
    "stt": SttConfig,
    "polish": PolishConfig,
    "audio": AudioConfig,
}

HARBOR_BASE = os.environ.get("MURMUR_HARBOR_BASE", "harbor.example.invalid/r/chatgpt").rstrip("/")
_AUTH_MODES = ("entra", "key", "harbor")


def config_dir() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return Path(base) / "murmur"


def data_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return Path(base) / "murmur"


def default_config_path() -> Path:
    env = os.environ.get("MURMUR_CONFIG", "").strip()
    return Path(os.path.expanduser(env)) if env else config_dir() / "config.toml"


def resolve_dictionary_path(path: str | None) -> str:
    """polish.dictionary_path -> the file to read: "" means <config dir>/dictionary.txt, the same
    directory rule as config.toml (so STT keywords and polish always read the same file)."""
    p = (path or "").strip()
    return os.path.expanduser(p) if p else str(config_dir() / "dictionary.txt")


# Azure resource names (custom subdomains): 2-64 letters, digits and hyphens, no leading/trailing hyphen.
_ACCOUNT_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$")
_SERVICE_LABELS = ("openai", "services.ai", "cognitiveservices")
_CLOUDS = ("azure.com", "azure.us", "azure.cn")


def azure_account(azure: AzureConfig) -> tuple[str, str] | None:
    """(resource name, cloud domain) for a valid ``resource_host``: a bare resource name
    ("example-southindia") or ``<name>.{openai,services.ai,cognitiveservices}.azure.{com,us,cn}``.
    None for anything else (a typo such as "...openai.azure.co" or a foreign host): the backends then
    refuse to send credentials anywhere. STT and LLM hosts are both derived from this one name."""
    host = (azure.resource_host or "").strip().lower().rstrip(".")
    if _ACCOUNT_RE.match(host):
        return host, "azure.com"
    for cloud in _CLOUDS:
        for label in _SERVICE_LABELS:
            suffix = f".{label}.{cloud}"
            if host.endswith(suffix) and _ACCOUNT_RE.match(host[:-len(suffix)]):
                return host[:-len(suffix)], cloud
    return None


def _coerce(value: Any, default: Any, where: str) -> Any:
    """Convert a TOML value to the type of the field default; None = rejected."""
    kind = type(default)
    if kind is bool:
        return value if isinstance(value, bool) else None
    if kind is int:
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
        return None
    if kind is float:
        if isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            return float(value)
        return None
    if kind is str:
        return value if isinstance(value, str) else None
    return value


def _apply_section(obj: Any, values: dict[str, Any], section: str) -> None:
    fields = {f.name: f for f in dataclasses.fields(obj)}
    for key, value in values.items():
        if key not in fields:
            log.warning("config: unknown key [%s] %s (ignored)", section, key)
            continue
        default = getattr(obj, key)
        coerced = _coerce(value, default, f"{section}.{key}")
        if coerced is None:
            log.warning("config: [%s] %s has the wrong type %s (keeping default %r)",
                        section, key, type(value).__name__, default)
            continue
        setattr(obj, key, coerced)


def _validate(cfg: Config) -> None:
    if cfg.azure.auth not in _AUTH_MODES:
        log.warning("config: azure.auth=%r is not one of %s; using 'entra'", cfg.azure.auth, _AUTH_MODES)
        cfg.azure.auth = "entra"
    if cfg.azure.auth != "harbor" and azure_account(cfg.azure) is None:
        log.error("config: azure.resource_host=%r is neither an Azure resource name nor a "
                  "<name>.openai/services.ai/cognitiveservices.azure.com host: no Azure request will be "
                  "sent (credentials stay local)", cfg.azure.resource_host)
    if cfg.audio.preroll_ms < 0:
        cfg.audio.preroll_ms = 0
    if cfg.audio.preroll_ms > 5000:
        log.warning("config: audio.preroll_ms=%d capped at 5000", cfg.audio.preroll_ms)
        cfg.audio.preroll_ms = 5000
    if cfg.audio.max_session_s < 10:
        log.warning("config: audio.max_session_s=%d raised to 10", cfg.audio.max_session_s)
        cfg.audio.max_session_s = 10


def load_config(path: str | None = None) -> Config:
    """Load the TOML config (all keys optional) and apply environment overrides.

    ``path=None`` uses ``$MURMUR_CONFIG`` or ``~/.config/murmur/config.toml``; a missing file means
    defaults. A malformed file is logged and ignored (defaults), never fatal.
    """
    cfg = Config()
    p = Path(os.path.expanduser(path)) if path else default_config_path()
    data: dict[str, Any] = {}
    try:
        with open(p, "rb") as fh:
            data = tomllib.load(fh)
        log.debug("config: loaded %s", p)
    except FileNotFoundError:
        if path:
            log.warning("config: %s not found; using defaults", p)
    except (OSError, tomllib.TOMLDecodeError) as e:
        log.error("config: cannot read %s (%s); using defaults", p, e)
        data = {}

    for section, values in data.items():
        if section not in _SECTIONS:
            log.warning("config: unknown section [%s] (ignored)", section)
            continue
        if not isinstance(values, dict):
            log.warning("config: [%s] must be a table (ignored)", section)
            continue
        _apply_section(getattr(cfg, section), values, section)

    env_src = os.environ.get("MURMUR_AUDIO_SOURCE")
    if env_src is not None:
        cfg.audio.source = env_src.strip()
    env_auth = os.environ.get("MURMUR_AZURE_AUTH", "").strip()
    if env_auth:
        cfg.azure.auth = env_auth
    if cfg.azure.auth == "harbor":
        # The Live Sessions API has no Realtime or batch transcription deployment here.
        cfg.stt.model = "gpt-live-1.2"
        cfg.stt.fallback_model = cfg.stt.fallback_http_model = ""
        cfg.polish.model = cfg.polish.fallback_model = ""
        cfg.polish.command_model = "gpt-6.3-astra"
    _validate(cfg)
    return cfg


# Known Azure region names (lower case, no spaces) used to derive the status "region" from the
# resource host name ("example-southindia" -> "southindia").
_REGIONS = (
    "southindia", "centralindia", "westindia", "jioindiawest", "jioindiacentral",
    "eastus", "eastus2", "westus", "westus2", "westus3", "centralus", "northcentralus",
    "southcentralus", "westcentralus", "canadacentral", "canadaeast", "brazilsouth",
    "northeurope", "westeurope", "uksouth", "ukwest", "francecentral", "germanywestcentral",
    "swedencentral", "switzerlandnorth", "norwayeast", "polandcentral", "italynorth", "spaincentral",
    "uaenorth", "qatarcentral", "southafricanorth", "eastasia", "southeastasia", "japaneast",
    "japanwest", "koreacentral", "australiaeast", "australiasoutheast",
)


def azure_region(azure: AzureConfig) -> str:
    """Best-effort region of the resource for status display ("" if it cannot be told)."""
    host = azure.resource_host.lower().split(".")[0]
    for r in sorted(_REGIONS, key=len, reverse=True):
        if host.endswith("-" + r) or host == r:
            return r
    return ""
