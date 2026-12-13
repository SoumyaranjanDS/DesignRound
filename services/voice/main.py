from contextlib import asynccontextmanager
import io
import os
from tempfile import NamedTemporaryFile
from typing import Optional
import wave

from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from tts_providers import get_tts_provider

_whisper_model = None
_readiness = {
    "tts": {"provider": os.getenv("LOCAL_TTS_PROVIDER", "kokoro"), "ready": False, "error": None},
    "stt": {"model": os.getenv("LOCAL_WHISPER_MODEL", "base.en"), "ready": False, "error": None},
}


def _build_silent_wav_bytes(duration_ms: int = 120, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00" * (int(sample_rate * duration_ms / 1000) * 2))
    return buf.getvalue()


def warm_voice_service() -> dict:
    tts_provider_name = os.getenv("LOCAL_TTS_PROVIDER", "kokoro")
    _readiness["tts"]["provider"] = tts_provider_name
    try:
        provider = get_tts_provider(tts_provider_name)
        _ = provider.synthesize("Ready.")
        _readiness["tts"]["ready"] = True
        _readiness["tts"]["error"] = None
    except Exception as exc:
        _readiness["tts"]["ready"] = False
        _readiness["tts"]["error"] = str(exc)

    try:
        model = get_whisper_model()
        tmp_path = None
        try:
            with NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
                tmp.write(_build_silent_wav_bytes())
                tmp_path = tmp.name
            segments_iter, _ = model.transcribe(tmp_path, language="en", vad_filter=False)
            list(segments_iter)
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
        _readiness["stt"]["ready"] = True
        _readiness["stt"]["error"] = None
    except Exception as exc:
        _readiness["stt"]["ready"] = False
        _readiness["stt"]["error"] = getattr(exc, "detail", None) or str(exc)

    return _readiness


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if os.getenv("VOICE_SKIP_WARMUP", "").lower() != "true":
        warm_voice_service()
    yield


app = FastAPI(title="DesignRound Voice Service", version="0.2.0", lifespan=lifespan)


def get_whisper_model():
    global _whisper_model
    if _whisper_model is None:
        try:
            # pyrefly: ignore[missing-import]
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise HTTPException(
                status_code=503,
                detail="faster-whisper is not installed in services/voice.",
            ) from exc

        model_size = os.getenv("LOCAL_WHISPER_MODEL", "base.en")
        device = os.getenv("LOCAL_WHISPER_DEVICE", "cpu")
        compute_type = os.getenv("LOCAL_WHISPER_COMPUTE", "int8")
        _whisper_model = WhisperModel(model_size, device=device, compute_type=compute_type)
    return _whisper_model


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "voice",
        "tts": dict(_readiness["tts"]),
        "stt": dict(_readiness["stt"]),
    }


@app.post("/stt")
async def stt_transcribe(
    file: UploadFile = File(...),
    prompt: Optional[str] = Form(default=None),
    word_timestamps: bool = Form(default=True),
):
    data = await file.read()
    if not data:
        return {"text": "", "words": [], "segments": []}

    model = get_whisper_model()
    suffix = ".webm" if "webm" in (file.content_type or "") else ".wav"
    tmp_path = None
    try:
        with NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name

        segments_iter, _info = model.transcribe(
            tmp_path,
            language="en",
            initial_prompt=prompt,
            word_timestamps=word_timestamps,
            vad_filter=True,
        )
        segments_list = list(segments_iter)
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    words = []
    segments_out = []
    texts = []
    for seg in segments_list:
        seg_text = (seg.text or "").strip()
        if seg_text:
            texts.append(seg_text)
        segments_out.append(
            {
                "text": seg_text,
                "start": seg.start,
                "end": seg.end,
                "no_speech_prob": getattr(seg, "no_speech_prob", 0.0),
            }
        )
        if getattr(seg, "words", None):
            for w in seg.words:
                words.append({"word": w.word, "start": w.start, "end": w.end})

    return {
        "text": " ".join(texts).strip(),
        "words": words,
        "segments": segments_out,
    }


class TtsRequest(BaseModel):
    text: str
    voice: Optional[str] = None
    provider: Optional[str] = None


@app.post("/tts")
def tts_synthesize(req: TtsRequest):
    clean_text = (req.text or "").strip()
    if not clean_text:
        raise HTTPException(status_code=400, detail="Text is required.")

    try:
        provider = get_tts_provider(req.provider)
        wav_bytes = provider.synthesize(clean_text, voice=req.voice)
        return Response(content=wav_bytes, media_type="audio/wav")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.websocket("/ws/audio")
async def audio_ws(websocket: WebSocket):
    await websocket.accept()
    try:
        while True:
            _data = await websocket.receive_bytes()
    except WebSocketDisconnect:
        return
