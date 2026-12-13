<div align="center">

<img src="./apps/web/public/logos/designround-lockup-light.svg" alt="DesignRound" width="560" />

<br />

**Practice system design the way interviews really feel.**
An AI interviewer that watches your whiteboard, hears you think aloud, and pushes back like a real engineer.

<br />

![JavaScript](https://img.shields.io/badge/JavaScript-ESM-0A2A2F?style=for-the-badge&logo=javascript&logoColor=FFD23F)
![React](https://img.shields.io/badge/React-Vite-0A2A2F?style=for-the-badge&logo=react&logoColor=FF6B2C)
![Tailwind](https://img.shields.io/badge/Tailwind-v4-0A2A2F?style=for-the-badge&logo=tailwindcss&logoColor=FF6B2C)
![Express](https://img.shields.io/badge/Express-Socket.IO-0A2A2F?style=for-the-badge&logo=express&logoColor=F6F1E7)
![MongoDB](https://img.shields.io/badge/MongoDB-0A2A2F?style=for-the-badge&logo=mongodb&logoColor=FF6B2C)
![Redis](https://img.shields.io/badge/Redis-0A2A2F?style=for-the-badge&logo=redis&logoColor=FF6B2C)
![FastAPI](https://img.shields.io/badge/FastAPI-Voice-0A2A2F?style=for-the-badge&logo=fastapi&logoColor=FFD23F)
![Qwen via Groq](https://img.shields.io/badge/Qwen-via_Groq-FF6B2C?style=for-the-badge)

[Why](#why-designround) · [Features](#what-it-does) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Configuration](#configuration) · [Roadmap](#roadmap)

</div>

---

## Why DesignRound

Most system design prep is reading. You study a URL shortener, nod along, and then freeze in a real interview because nobody asked you _"what happens when this cache goes down?"_ while you were still drawing.

Chatbots can quiz you, but they only see what you type. A real interviewer sees your diagram take shape, notices when you erase a box and say nothing, waits while you think, and interrupts at the right moment.

**DesignRound is built to feel like that room.** You get a vague problem, a blank whiteboard, and an interviewer that reads your Excalidraw canvas as structured data, follows where you point, and runs a proper interview from requirements to wrap-up, then hands you an evidence-backed scorecard.

## What it does

|     | Capability                          | What it means for you                                                                                                                                 |
| --- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🧠  | **Reads the diagram, not pixels**   | The whiteboard is parsed from Excalidraw element data into a compact graph of components and connections. No screenshots, no guessing at handwriting. |
| 🎙️  | **Listens while you draw**          | Speech, drawing and cursor movement share one timeline and are fused into a single "turn" before the model sees them.                                 |
| 👆  | **Understands "this" and "here"**   | Hover a box and say _"this handles the writes"_. The interviewer resolves the pointing to the right component.                                        |
| 🕵️  | **Notices silent changes**          | Draw a database, erase it, draw another? That is treated as a design revision and asked about later, not lost.                                        |
| 🧭  | **Runs a real interview structure** | Intro, requirements, estimation, API and data, high-level design, deep dive, failure handling, wrap-up. With time budgets and pacing.                 |
| 🪜  | **Hints, not answers**              | When you are stuck you get the smallest useful nudge. How far up the hint ladder you needed is part of your score.                                    |
| 📊  | **Scorecards with evidence**        | Scores by dimension, with quotes and timestamps from your own interview, plus concrete practice recommendations.                                      |
| 🔒  | **Hidden rubric**                   | The rubric, hidden requirements and probes stay on the server, so the interview cannot be gamed from the browser.                                     |

## How an interview feels

> _Illustrative example_
>
> **Interviewer:** Let's design a service like bit.ly. Start wherever you like.
>
> **You** _(drawing a box labeled "API", pausing)_: Before I draw more, can I ask about scale?
>
> **Interviewer:** Sure. What would you like to know?
>
> **You** _(hovering over the database, then erasing it)_ …
>
> **Interviewer** _(a few minutes later, at a natural pause)_: Earlier you drew a SQL database and replaced it with a key-value store. What changed your mind?

## How it works

### Architecture

```mermaid
flowchart LR
    subgraph Web["apps/web · React + Vite + Excalidraw"]
        WB["Whiteboard"]
        MIC["Microphone"]
        BUS["Event bus · one timeline"]
        WB --> BUS
        MIC --> BUS
    end

    subgraph API["apps/api · Express + Socket.IO"]
        ASM["Turn assembler"]
        EVAL["Rubric evaluator"]
        DIR["Director · rule based"]
        GEN["Utterance generator"]
        ASM --> EVAL --> DIR --> GEN
    end

    subgraph Voice["services/voice · FastAPI"]
        STT["VAD + speech to text"]
        TTS["Text to speech"]
    end

    LLM["Qwen via Groq"]
    REDIS[("Redis · live session state")]
    MONGO[("MongoDB · sessions, scorecards")]

    BUS -- "diagram, cursor, text" --> ASM
    BUS -- "audio" --> STT
    STT -- "transcript + word timings" --> ASM
    EVAL --> LLM
    GEN --> LLM
    GEN -- "sentences" --> TTS
    DIR --- REDIS
    ASM --- MONGO
```

### The core ideas

1. **One timeline.** Drawing events, cursor dwell and speech are stamped on the same clock. A candidate _turn_ is everything that happened between starting to speak and pausing, fused into one record such as `[pointing at: Order Service] this handles all the writes`.
2. **The Director decides, the model phrases.** A deterministic, unit-testable Director picks what the interviewer should do next (nudge, probe, transition, answer a question, stay quiet). The LLM only judges answers and words the reply. It never decides phase transitions.
3. **Diagram changes are context, not prompts.** A new box does not trigger a comment. Changes are debounced, classified (scratch work, real revision, abandoned idea, hesitation) and held until a natural pause.
4. **Everything runs on one model.** A single Qwen model served through Groq's OpenAI-compatible API handles evaluation, interviewing and scoring. Swapping providers is an environment variable change.

### The interview flow

```mermaid
flowchart LR
    A["Intro"] --> B["Requirements"]
    B --> C["Estimation"]
    C --> D["API and data"]
    D --> E["High-level design"]
    E --> F["Deep dive"]
    F --> G["Failure and trade-offs"]
    G --> H["Wrap-up"]
    H --> I["Scorecard"]
```

| Phase                  | Share of time | What the interviewer is looking for                                                   |
| ---------------------- | ------------- | ------------------------------------------------------------------------------------- |
| Intro                  | ~4%           | You restate the problem in your own words                                             |
| Requirements           | ~14%          | Clarifying questions, functional vs non-functional split, scale, what is out of scope |
| Estimation             | ~10%          | QPS derived from users, read/write split, storage over time                           |
| API and data           | ~10%          | Core endpoints, main entities, storage choice **with a reason**                       |
| High-level design      | ~22%          | Every core use case traced end to end, every requirement mapped to a component        |
| Deep dive              | ~26%          | One or two areas explored beyond buzzwords, with real trade-offs                      |
| Failure and trade-offs | ~10%          | Single points of failure, replication, failover, monitoring                           |
| Wrap-up                | ~4%           | You summarize the design and its limits                                               |

Phases are a guide, not a rail. If you bring up caching during requirements, you still get credit for it.

### The problem bank

Problems are curated records, not random prompts. Each carries its own hidden requirements, expected components, deep-dive options and probes, so a vague prompt rewards the candidate who discovers the details by asking.

```json
{
  "id": "url-shortener",
  "title": "Design a URL shortener",
  "level": "beginner",
  "prompt": "Design a service like bit.ly.",
  "hiddenRequirements": ["custom aliases", "link expiry", "click analytics"],
  "expectedComponents": [
    "API servers",
    "ID generator",
    "key-value store",
    "cache",
    "load balancer"
  ],
  "deepDiveOptions": [
    "unique short-code generation without collisions",
    "handling a viral link (hot key)"
  ],
  "probes": [
    "What happens if two users shorten the same URL?",
    "How would you prevent abuse and spam?"
  ]
}
```

Problem definitions live in [`content/problems`](./content/problems).

## Tech stack

| Layer        | Technology                                                  |
| ------------ | ----------------------------------------------------------- |
| **Web**      | React, Vite, Tailwind CSS v4, Excalidraw                    |
| **API**      | Node.js, Express, Socket.IO, OpenAI SDK pointed at Groq     |
| **Language** | JavaScript (ESM) across the JS workspaces                   |
| **Model**    | Qwen via Groq's OpenAI-compatible endpoint                  |
| **Data**     | MongoDB (sessions, scorecards), Redis (live state)          |
| **Voice**    | Python, FastAPI (STT, VAD and TTS arrive in milestone M4)   |
| **Shared**   | Zod schemas and protocol constants in `@designround/shared` |

## Workspace layout

```text
designround/
├── apps/
│   ├── web/                 React + Vite + Tailwind v4 + Excalidraw client
│   └── api/                 Express + Socket.IO + interview engine + OpenAI SDK (Groq Qwen)
├── services/
│   └── voice/               Python FastAPI voice service (STT / VAD / TTS in M4)
├── packages/
│   └── shared/              Shared Zod schemas and protocol constants (@designround/shared)
└── content/
    └── problems/            Problem bank JSON definitions (M2)
```

## Quick start

### Prerequisites

- Node.js 20 or newer and npm
- Python 3.11 or newer (for the voice service)
- Docker (for Redis)
- A running MongoDB instance, local or hosted
- A [Groq](https://console.groq.com) API key

### 1. Configure the environment

Copy `.env.example` to `.env` (or configure `apps/api/.env` and `apps/web/.env` separately) and fill in your values. See [Configuration](#configuration).

### 2. Run it locally

Start Redis in Docker, then run `api`, `web` and `voice` locally:

```bash
docker compose up -d redis
npm install
npm run dev:api
npm run dev:web
uvicorn main:app --app-dir services/voice --port 8000 --reload
```

Run each long-lived command in its own terminal.

### 3. Build, preflight, and test

```bash
npm run doctor         # preflight checks for API, Redis, Mongo, LLM, Voice, STT, TTS
npm test               # Node/React workspaces (Vitest)
npm run lint           # ESLint across JS workspaces
npm run build          # Production Vite build
python -m pytest services/voice
```

### 4. Optional local voice engines (`services/voice`)

Local TTS (**Kokoro** or **Piper**) and local STT (**faster-whisper**) are optional installs in `services/voice`:

```bash
# Kokoro ONNX TTS (default when TTS_PROVIDER=local, LOCAL_TTS_ENGINE=kokoro)
pip install kokoro-onnx

# Or Piper TTS (when LOCAL_TTS_ENGINE=piper)
pip install piper-tts

# Optional local Whisper STT (when STT_PROVIDER=local)
pip install faster-whisper
```

For quick zero-quota UI/flow testing without hitting Groq or local GPU models, set `LLM_MOCK=true`, `STT_MOCK=true`, and `TTS_MOCK=true`.

## Configuration

| Variable               | Default / Example                          | Purpose                                                                                              |
| ---------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `MONGO_URL`            | `mongodb://localhost:27017/interviewboard` | MongoDB connection string                                                                            |
| `REDIS_URL`            | `redis://localhost:6379`                   | Live session state (4h TTL; memory fallback is dev-only)                                             |
| `CLIENT_ORIGIN`        | `http://localhost:5173`                    | Comma-separated CORS allowlist                                                                       |
| `HTTP_RATE_LIMIT_PER_MIN` | `120`                                   | Per-IP HTTP `/api` rolling rate limit per minute                                                     |
| `LLM_BASE_URL`         | `https://api.groq.com/openai/v1`           | OpenAI-compatible endpoint                                                                           |
| `LLM_API_KEY`          | `<your-groq-api-key>`                      | Your Groq API key. Never commit it.                                                                  |
| `LLM_MODEL`            | `qwen/qwen3.8-27b`                         | Default Qwen model (`reasoning_effort: "none"`)                                                      |
| `FAST_MODEL`           | defaults to `LLM_MODEL`                    | Model used for fast structured signals & rubric evaluation                                           |
| `SMART_MODEL`          | defaults to `LLM_MODEL`                    | Model used for interviewer replies & end-of-round feedback reports                                   |
| `FALLBACK_LLM_MODEL`   | `openai/gpt-oss-20b`                       | Explicit fallback model if primary fails                                                             |
| `LLM_MOCK`             | `false` (`true` for offline mode)          | Returns canned schema-valid signals, rubric updates, interviewer replies, and feedback at zero quota |
| `SESSION_TOKEN_CAP`    | `200000`                                   | Per-session total token cap; wraps session cleanly at cap                                            |
| `STT_PROVIDER`         | `groq` \| `local`                          | Speech-to-text backend (`groq` Whisper or local `faster-whisper`)                                    |
| `STT_MOCK`             | `false`                                    | Canned STT responses with synthetic word timestamps                                                  |
| `STT_MODEL`            | `whisper-large-v3`                         | Groq Whisper model identifier                                                                        |
| `TTS_PROVIDER`         | `local` \| `groq` \| `mock`                | Text-to-speech backend                                                                               |
| `LOCAL_TTS_ENGINE`     | `kokoro` \| `piper`                        | Engine used inside `services/voice` when `TTS_PROVIDER=local`                                        |
| `TTS_VOICE`            | `am_adam` (local) / `troy` (groq)          | Single locked interviewer voice ID for the whole session                                             |
| `TTS_MOCK`             | `false`                                    | Canned WAV synthesis for zero-quota testing                                                          |
| `VOICE_SERVICE_URL`    | `http://localhost:8000`                    | URL of `services/voice` FastAPI service                                                              |
| `ENDPOINT_SILENCE_MS`  | `750`                                      | End-of-speech VAD wait window (extended by `+600ms` on continuation words or drawing)                |

> **Token Budgeter & Split Behavior:** `tokenBudgeter` tracks per-model per-minute (`8,000 TPM`) and per-day (`200,000 TPD`) usage directly from Groq `x-ratelimit-*` headers, honors `retry-after` up to 2 retries on `429`, and drops low-priority background work (interval notes / optional rubric calls) before starving spoken interviewer replies.

## Roadmap

DesignRound is built in milestones. Each one is usable on its own, and text mode always works before voice.

| Milestone | Focus                                                                                     |
| --------- | ----------------------------------------------------------------------------------------- |
| **M0**    | Monorepo scaffold, shared package, CI                                                     |
| **M1**    | Canvas pipeline: Excalidraw to graph, change log, debounce, cursor dwell                  |
| **M2**    | Interview engine in text mode: problem bank, phases, Director, rubric evaluator           |
| **M3**    | Scoring and history: scorecards, accounts, adaptive problem selection                     |
| **M4**    | Voice: streaming speech to text, endpointing, text to speech, barge-in                    |
| **M5**    | Multimodal fusion: aligning words like _"this"_ and _"here"_ to cursor and drawing events |
| **M6**    | Hardening: session replay tests, rate limits, error paths                                 |

## Design principles

- **Structured over pixels.** The model reads a graph, not a screenshot.
- **Rules decide, models phrase.** Interview behavior stays predictable and testable.
- **Silence is part of the interview.** Not every event deserves a reply.
- **Ask, do not tell.** Hints escalate gradually and are always recorded.
- **Secrets stay server-side.** The rubric never reaches the browser.
- **Text first, voice second.** Every feature works typed before it works spoken.

## Brand

| Role           | Color                                                                                         | Hex       |
| -------------- | --------------------------------------------------------------------------------------------- | --------- |
| Background     | ![Deep teal](https://img.shields.io/badge/Deep_teal-%230A2A2F-0A2A2F?style=flat-square)       | `#0A2A2F` |
| Primary accent | ![Burnt orange](https://img.shields.io/badge/Burnt_orange-%23FF6B2C-FF6B2C?style=flat-square) | `#FF6B2C` |
| Highlight      | ![Sunny yellow](https://img.shields.io/badge/Sunny_yellow-%23FFD23F-FFD23F?style=flat-square) | `#FFD23F` |
| Text           | ![Warm cream](https://img.shields.io/badge/Warm_cream-%23F6F1E7-F6F1E7?style=flat-square)     | `#F6F1E7` |
| Secondary text | ![Soft sage](https://img.shields.io/badge/Soft_sage-%238FB5B2-8FB5B2?style=flat-square)       | `#8FB5B2` |

**Typeface:** [Unbounded](https://fonts.google.com/specimen/Unbounded) (500 and 800) for the logo and headings.

## Contributing

Issues and pull requests are welcome. Before opening a PR:

1. Run `npm test` and `pytest services/voice`.
2. Keep the Director deterministic. The model must never decide phase transitions.
3. Never expose rubric data, hidden requirements or probes to the client.

## License

Released under the MIT License. See [`LICENSE`](./LICENSE).

---

<div align="center">

Built by **[Soumyaranjan](https://github.com/SoumyaranjanDS)** · [Portfolio](https://soumya.site) · [LinkedIn](https://www.linkedin.com/in/soumyaranjanlink/)

_Practice the round before the round._

</div>
