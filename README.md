# DesignRound

AI System Design Interviewer (MERN + Python Voice Service) implemented in **JavaScript (ESM)** with a **single Qwen model via Groq** (`https://api.groq.com/openai/v1`).

## Workspace Layout

- `apps/web` — React + Vite + Tailwind v4 + Excalidraw client
- `apps/api` — Express + Socket.IO + Interview engine + OpenAI SDK (Groq Qwen)
- `services/voice` — Python FastAPI voice service (STT/VAD/TTS in M4)
- `packages/shared` — Shared Zod schemas and protocol constants (`@designround/shared`)
- `content/problems` — Problem bank JSON definitions (M2)

## Environment Configuration

Copy `.env.example` to `.env` (or configure `apps/api/.env` and `apps/web/.env`) and set:

- `LLM_BASE_URL=https://api.groq.com/openai/v1`
- `LLM_API_KEY=<your-groq-api-key>`
- `LLM_MODEL=qwen/qwen3.8-27b` (`FAST_MODEL` and `SMART_MODEL` default to `LLM_MODEL`)

## Commands

```bash
npm install
npm run lint
npm test
npm run build
docker compose up --build
```
