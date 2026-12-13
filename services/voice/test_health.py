from types import SimpleNamespace
from fastapi.testclient import TestClient
import main

client = TestClient(main.app)


def test_health():
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["service"] == "voice"
    assert "tts" in body and "ready" in body["tts"]
    assert "stt" in body and "ready" in body["stt"]


def test_local_stt_returns_word_timestamps(monkeypatch):
    fake_segment = SimpleNamespace(
        text="Redis cache layer",
        start=0.0,
        end=1.4,
        no_speech_prob=0.05,
        words=[
            SimpleNamespace(word="Redis", start=0.1, end=0.5),
            SimpleNamespace(word="cache", start=0.6, end=1.0),
        ],
    )

    class FakeModel:
        def transcribe(self, path, **_kwargs):
            return iter([fake_segment]), None

    monkeypatch.setattr(main, "get_whisper_model", lambda: FakeModel())

    res = client.post(
        "/stt",
        files={"file": ("turn.wav", b"RIFFfakewavbytes", "audio/wav")},
        data={"prompt": "System design", "word_timestamps": "true"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["text"] == "Redis cache layer"
    assert len(body["words"]) == 2
    assert body["words"][0]["word"] == "Redis"


def test_local_tts_provider_interface(monkeypatch):
    seen = {}

    class FakeTts:
        def __init__(self, name):
            self.name = name

        def synthesize(self, text, voice=None):
            seen["provider"] = self.name
            seen["text"] = text
            seen["voice"] = voice
            return b"RIFFfakewav"

    monkeypatch.setattr(main, "get_tts_provider", lambda name=None: FakeTts(name or "kokoro"))

    res_kokoro = client.post("/tts", json={"text": "Tell me about sharding.", "provider": "kokoro"})
    assert res_kokoro.status_code == 200
    assert res_kokoro.headers["content-type"].startswith("audio/wav")
    assert res_kokoro.content == b"RIFFfakewav"
    assert seen["provider"] == "kokoro"

    res_piper = client.post("/tts", json={"text": "What about latency?", "provider": "piper"})
    assert res_piper.status_code == 200
    assert seen["provider"] == "piper"


def test_kokoro_unknown_voice_falls_back_to_default():
    import numpy as np
    from tts_providers import KokoroTtsProvider

    calls = []

    class FakeOnnx:
        def get_voices(self):
            return ["af_heart", "am_adam"]

        def create(self, text, voice, speed=1.0, lang="en-us"):
            calls.append((text, voice, speed, lang))
            return np.zeros(1600, dtype=np.float32), 24000

    provider = KokoroTtsProvider(lang_code="a", default_voice="am_adam")
    provider._onnx = FakeOnnx()

    wav_bytes = provider.synthesize("Hello there", voice="troy")
    assert wav_bytes[:4] == b"RIFF"
    assert calls == [("Hello there", "am_adam", 1.0, "en-us")]
