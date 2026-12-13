from fastapi import FastAPI, WebSocket, WebSocketDisconnect

app = FastAPI(title="DesignRound Voice Service", version="0.1.0")


@app.get("/health")
def health():
    return {"ok": True, "service": "voice"}


@app.websocket("/ws/audio")
async def audio_ws(websocket: WebSocket):
    await websocket.accept()
    try:
        while True:
            _data = await websocket.receive_bytes()
    except WebSocketDisconnect:
        return
