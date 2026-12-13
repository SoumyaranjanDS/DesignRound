from __future__ import annotations

import importlib
import io
import os
import subprocess
import wave
from abc import ABC, abstractmethod
from tempfile import NamedTemporaryFile
from typing import Any, Optional

import numpy as np

_KOKORO_LANG_MAP = {
    "a": "en-us",
    "b": "en-gb",
    "en-us": "en-us",
    "en-gb": "en-gb",
}


def _float32_to_wav_bytes(samples: np.ndarray, sample_rate: int = 24000) -> bytes:
    """Encodes mono float32 [-1..1] PCM samples into 16-bit WAV bytes."""
    arr = np.asarray(samples, dtype=np.float32)
    arr = np.clip(arr, -1.0, 1.0)
    int16 = (arr * 32767.0).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(int16.tobytes())
    return buf.getvalue()


class TtsProvider(ABC):
    name: str

    @abstractmethod
    def synthesize(self, text: str, voice: Optional[str] = None) -> bytes:
        """Synthesizes `text` into mono WAV bytes."""


class KokoroTtsProvider(TtsProvider):
    name = "kokoro"

    def __init__(self, lang_code: str = "a", default_voice: str = "am_adam"):
        self.lang_code = lang_code
        self.default_voice = default_voice
        self._onnx: Any = None
        self._pipeline: Any = None

    def _get_engine(self) -> tuple[str, Any]:
        if self._onnx is not None:
            return ("onnx", self._onnx)
        if self._pipeline is not None:
            return ("torch", self._pipeline)

        models_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models")
        model_path = os.getenv("KOKORO_MODEL_PATH") or os.path.join(models_dir, "kokoro-v1.0.onnx")
        voices_path = os.getenv("KOKORO_VOICES_PATH") or os.path.join(models_dir, "voices-v1.0.bin")

        onnx_missing_models = False
        try:
            kokoro_onnx = importlib.import_module("kokoro_onnx")
            Kokoro = kokoro_onnx.Kokoro
            if os.path.exists(model_path) and os.path.exists(voices_path):
                self._onnx = Kokoro(model_path, voices_path)
                return ("onnx", self._onnx)
            onnx_missing_models = True
        except ImportError:
            pass

        try:
            kokoro_mod = importlib.import_module("kokoro")
            KPipeline = kokoro_mod.KPipeline
            self._pipeline = KPipeline(lang_code=self.lang_code)
            return ("torch", self._pipeline)
        except ImportError as exc:
            if onnx_missing_models:
                raise RuntimeError(
                    f"Kokoro ONNX model files missing: expected '{model_path}' and '{voices_path}'."
                ) from exc
            raise RuntimeError(
                "Kokoro TTS requires 'kokoro-onnx' with model files in services/voice/models/ (or 'kokoro')."
            ) from exc

    def _resolve_onnx_voice(self, engine: Any, requested_voice: str) -> str:
        get_voices = getattr(engine, "get_voices", None)
        if not callable(get_voices):
            return requested_voice
        available = list(get_voices())
        if not available:
            return requested_voice
        if requested_voice in available:
            return requested_voice
        if self.default_voice in available:
            return self.default_voice
        if "am_adam" in available:
            return "am_adam"
        return available[0]

    def synthesize(self, text: str, voice: Optional[str] = None) -> bytes:
        clean_text = (text or "").strip()
        if not clean_text:
            raise ValueError("Text is required.")

        kind, engine = self._get_engine()
        chosen_voice = (voice or "").strip() or self.default_voice

        if kind == "onnx":
            resolved_voice = self._resolve_onnx_voice(engine, chosen_voice)
            onnx_lang = _KOKORO_LANG_MAP.get(self.lang_code.strip().lower(), "en-us")
            audio, sample_rate = engine.create(
                clean_text,
                voice=resolved_voice,
                speed=1.0,
                lang=onnx_lang,
            )
            if audio is None or len(audio) == 0:
                raise RuntimeError("Kokoro ONNX produced empty audio.")
            return _float32_to_wav_bytes(np.asarray(audio, dtype=np.float32), sample_rate=int(sample_rate))

        chunks = []
        for _gs, _ps, audio in engine(clean_text, voice=chosen_voice, speed=1.0):
            if audio is not None:
                chunks.append(np.asarray(audio, dtype=np.float32))
        if not chunks:
            raise RuntimeError("Kokoro produced empty audio.")
        merged = np.concatenate(chunks)
        return _float32_to_wav_bytes(merged, sample_rate=24000)


class PiperTtsProvider(TtsProvider):
    name = "piper"

    def __init__(
        self,
        model_path: Optional[str] = None,
        piper_bin: Optional[str] = None,
    ):
        self.model_path = model_path or os.getenv("PIPER_MODEL_PATH", "")
        self.piper_bin = piper_bin or os.getenv("PIPER_BIN", "piper")
        self._voice: Any = None

    def _synthesize_with_python(self, text: str) -> Optional[bytes]:
        try:
            piper_voice_mod = importlib.import_module("piper.voice")
            PiperVoice = piper_voice_mod.PiperVoice
        except ImportError:
            return None

        if not self.model_path or not os.path.exists(self.model_path):
            raise RuntimeError("PIPER_MODEL_PATH is not set or missing on disk.")

        if self._voice is None:
            self._voice = PiperVoice.load(self.model_path)

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            if hasattr(self._voice, "synthesize_wav"):
                self._voice.synthesize_wav(text, wf)
            else:
                self._voice.synthesize(text, wf)
        return buf.getvalue()

    def synthesize(self, text: str, voice: Optional[str] = None) -> bytes:
        _ = voice
        clean_text = (text or "").strip()
        if not clean_text:
            raise ValueError("Text is required.")

        py_bytes = self._synthesize_with_python(clean_text)
        if py_bytes is not None:
            return py_bytes

        if not self.model_path or not os.path.exists(self.model_path):
            raise RuntimeError(
                "Piper TTS is unavailable: install 'piper-tts' or configure PIPER_MODEL_PATH."
            )

        out_path = None
        try:
            with NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
                out_path = tmp.name
            proc = subprocess.run(
                [self.piper_bin, "--model", self.model_path, "--output_file", out_path],
                input=clean_text.encode("utf-8"),
                capture_output=True,
                check=False,
                timeout=20,
            )
            if proc.returncode != 0 or not os.path.exists(out_path):
                err_msg = proc.stderr.decode("utf-8", errors="ignore").strip()
                raise RuntimeError(f"Piper CLI synthesis failed: {err_msg or proc.returncode}")
            with open(out_path, "rb") as f:
                return f.read()
        finally:
            if out_path and os.path.exists(out_path):
                try:
                    os.unlink(out_path)
                except OSError:
                    pass


_providers: dict[str, TtsProvider] = {}


def get_tts_provider(provider_name: Optional[str] = None) -> TtsProvider:
    chosen = (provider_name or os.getenv("LOCAL_TTS_PROVIDER", "kokoro")).strip().lower()
    if chosen not in ("kokoro", "piper"):
        raise ValueError(f"Unsupported local TTS provider '{chosen}'. Use 'kokoro' or 'piper'.")

    if chosen not in _providers:
        if chosen == "piper":
            _providers[chosen] = PiperTtsProvider()
        else:
            _providers[chosen] = KokoroTtsProvider(
                lang_code=os.getenv("KOKORO_LANG_CODE", "a"),
                default_voice=os.getenv("KOKORO_VOICE", "am_adam"),
            )
    return _providers[chosen]
