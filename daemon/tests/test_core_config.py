"""config.py: contract defaults, TOML loading, tolerance, env overrides."""
import dataclasses

from murmur.config import (AudioConfig, AzureConfig, Config, PolishConfig, SttConfig, azure_region,
                           load_config)


def test_contract_defaults(monkeypatch, tmp_path):
    monkeypatch.setenv("MURMUR_CONFIG", str(tmp_path / "none.toml"))
    monkeypatch.delenv("MURMUR_AUDIO_SOURCE", raising=False)
    monkeypatch.delenv("MURMUR_AZURE_AUTH", raising=False)
    cfg = load_config()
    assert cfg == Config()
    assert dataclasses.asdict(cfg.azure) == {"resource_host": "example-southindia", "auth": "entra"}
    assert dataclasses.asdict(cfg.stt) == {
        "model": "MAI-Transcribe-2-Streaming", "language": "en", "fallback_model": "gpt-live-transcribe",
        "fallback_http_model": "gpt-4o-mini-transcribe", "ping_s": 20.0, "rotate_before_expiry_s": 300.0,
        "clean_dictation": True, "live_typing": False}
    assert dataclasses.asdict(cfg.polish) == {
        "model": "gpt-5.6-luna", "fallback_model": "", "command_model": "gpt-5.6-luna",
        "first_token_timeout_s": 1.5, "total_timeout_s": 3.0,
        "dictionary_path": ""}                    # "" = <config dir>/dictionary.txt
    assert dataclasses.asdict(cfg.audio) == {"source": "", "preroll_ms": 500, "max_session_s": 900}
    # positional construction as in the contract
    Config(AzureConfig(), SttConfig(), PolishConfig(), AudioConfig())


def test_toml_values_types_and_unknown_keys(tmp_path, monkeypatch, caplog):
    monkeypatch.delenv("MURMUR_AUDIO_SOURCE", raising=False)
    p = tmp_path / "config.toml"
    p.write_text('''
[azure]
resource_host = "other-westus3"
[stt]
clean_dictation = false
ping_s = 15            # int -> float
language = 5           # wrong type -> default kept
bogus = 1
[polish]
total_timeout_s = 2.5
[audio]
preroll_ms = 300.0     # integral float -> int
max_session_s = 1
[extra]
x = 1
''')
    cfg = load_config(str(p))
    assert cfg.azure.resource_host == "other-westus3"
    assert cfg.stt.ping_s == 15.0 and isinstance(cfg.stt.ping_s, float)
    assert cfg.stt.clean_dictation is False
    assert cfg.stt.language == "en"
    assert cfg.polish.total_timeout_s == 2.5
    assert cfg.audio.preroll_ms == 300 and isinstance(cfg.audio.preroll_ms, int)
    assert cfg.audio.max_session_s == 10            # raised to the minimum
    text = caplog.text
    assert "bogus" in text and "[extra]" in text and "language" in text


def test_malformed_file_falls_back_to_defaults(tmp_path, monkeypatch):
    monkeypatch.delenv("MURMUR_AUDIO_SOURCE", raising=False)
    p = tmp_path / "config.toml"
    p.write_text("[azure\nresource_host = ")
    assert load_config(str(p)) == Config()


def test_env_overrides(tmp_path, monkeypatch):
    p = tmp_path / "c.toml"
    p.write_text('[audio]\nsource = "file:/a.wav"\n[azure]\nauth = "nonsense"\n')
    monkeypatch.setenv("MURMUR_CONFIG", str(p))
    monkeypatch.setenv("MURMUR_AUDIO_SOURCE", "file:/b.wav")
    cfg = load_config()
    assert cfg.audio.source == "file:/b.wav"
    assert cfg.azure.auth == "entra"                 # invalid value -> default
    monkeypatch.setenv("MURMUR_AZURE_AUTH", "key")
    assert load_config().azure.auth == "key"


def test_region_from_host():
    assert azure_region(AzureConfig()) == "southindia"
    assert azure_region(AzureConfig(resource_host="foo-westus3")) == "westus3"
    assert azure_region(AzureConfig(resource_host="foo-eastus2.openai.azure.com")) == "eastus2"
    assert azure_region(AzureConfig(resource_host="example-3987-resource")) == ""


def test_azure_account_validation():
    """SEC-7: credentials only ever go to <name>.{openai,services.ai,cognitiveservices}.azure.*"""
    from murmur.config import azure_account
    ok = {"example-southindia": ("example-southindia", "azure.com"),
          "example-SouthIndia.OpenAI.Azure.com": ("example-southindia", "azure.com"),
          "res1.services.ai.azure.com": ("res1", "azure.com"),
          "res1.cognitiveservices.azure.us": ("res1", "azure.us"),
          "res1.openai.azure.cn.": ("res1", "azure.cn")}
    for host, want in ok.items():
        assert azure_account(AzureConfig(resource_host=host)) == want, host
    for host in ("example-southindia.openai.azure.co", "attacker.example.net", "a.openai.azure.com.evil.io",
                 "x.y.openai.azure.com", "-bad", "bad-", "a", "", "has space", "x" * 65):
        assert azure_account(AzureConfig(resource_host=host)) is None, host


def test_invalid_resource_host_is_logged(tmp_path, caplog, monkeypatch):
    monkeypatch.delenv("MURMUR_AUDIO_SOURCE", raising=False)
    p = tmp_path / "c.toml"
    p.write_text('[azure]\nresource_host = "example-southindia.openai.azure.co"\n')
    load_config(str(p))
    assert "no Azure request will be sent" in caplog.text


def test_dictionary_path_follows_xdg_config_home(tmp_path, monkeypatch):
    """E2E-6: "" resolves next to config.toml (XDG_CONFIG_HOME respected); explicit paths win."""
    from murmur.config import resolve_dictionary_path
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    assert resolve_dictionary_path("") == str(tmp_path / "xdg" / "murmur" / "dictionary.txt")
    assert resolve_dictionary_path(None) == str(tmp_path / "xdg" / "murmur" / "dictionary.txt")
    assert resolve_dictionary_path("~/d.txt").endswith("/d.txt") and "~" not in resolve_dictionary_path("~/d.txt")
    monkeypatch.delenv("XDG_CONFIG_HOME")
    import os
    assert resolve_dictionary_path("") == os.path.expanduser("~/.config/murmur/dictionary.txt")
