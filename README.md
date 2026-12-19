# MeetMind — AI Meeting Intelligence

MeetMind uses **React + TypeScript**, **Python + FastAPI**, **Groq**, **Hindsight Memory**, and **PostgreSQL**. The front end is built with Vite; the starter's Express/tRPC gateway is retained only as the Manus OAuth/authentication gateway and passes authenticated business requests to the loopback-only FastAPI service. FastAPI owns analysis, memory operations, and PostgreSQL persistence.

## Development

- `pnpm dev`: starts the authenticated gateway, which launches FastAPI privately on `127.0.0.1:8011`, then serves the Vite application on the configured port (normally 3000).
- Install Python dependencies with `python3 -m pip install -r backend/requirements.txt` in a development environment.
- `pnpm check`: TypeScript validation. `pnpm test`: Node starter/API tests.
- `python3 -m compileall backend`: Python syntax check.
- `pnpm build`: Vite production build plus the gateway bundle. The container installs pinned Python and Node dependencies.

## Protected server configuration

Supply secrets only through the project's protected server-secrets environment. Required variables are `GROQ_API_KEY`, `HINDSIGHT_API_KEY`, and `MEETMIND_PG_URL`; optional values are `GROQ_MODEL` and `HINDSIGHT_API_URL`. If `GROQ_MODEL` is omitted, MeetMind uses `openai/gpt-oss-120b`, Groq's recommended production replacement for the retired `llama-3.3-70b-versatile`. In Manus, configure values through protected secret input; no credential file is included in the project. For local development, keep `.env` ignored by Git and use `.env.example` for variable names without credentials. No provider calls are made on page load or during builds/tests. An authenticated user's explicit upload triggers transcription and notes generation; explicit analysis and recall actions can also call configured providers. Groq usage may incur charges, and automatic provider retries are disabled.

## Large media uploads

The meeting dialog accepts MP4, MOV, WEBM, MKV, MP3, WAV, M4A, PDF, and TXT files; video/audio is capped at 1 GiB per file, PDF at 50 MiB, and TXT at 10 MiB. Authenticated uploads use 10 MiB presigned S3-compatible multipart parts, so the payload goes directly from browser to private object storage without being buffered by Express or FastAPI. Configure protected `S3_ENDPOINT_URL` (optional for AWS S3), `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `MEETMIND_PG_URL`. Configure bucket CORS to allow the Preview/production origins, `PUT`, and expose `ETag`; keep the bucket private. PostgreSQL stores job status and results. Processing downloads the object, extracts 16 kHz mono FLAC with FFmpeg, splits it into overlapping 8-minute chunks below Groq's documented request limit, transcribes with the selected Whisper model/language, generates meeting intelligence, and attempts Hindsight retention.

The app limit is 1 GiB and file bytes bypass the app reverse proxy. The external service credentials are stored as protected secrets, but bucket permissions/CORS and end-to-end media processing still need a live user-initiated validation. The current asynchronous execution uses FastAPI background tasks, not a durable external queue. A production deployment still needs a persistent worker/queue with retries and monitoring, object-store lifecycle cleanup, CORS, and enough temporary disk. A 1 GiB end-to-end deployment is not claimed as verified until tested with those services.

The initialized Manus database is MySQL-compatible rather than PostgreSQL. MeetMind therefore uses the external PostgreSQL DSN `MEETMIND_PG_URL` and does not mislabel the starter database as PostgreSQL. FastAPI creates its per-user `meetmind_workspaces` table when that DSN is available. Until then, user-created meeting drafts and action items are saved locally in the current browser and Settings discloses the limitation.

## Demonstration and boundaries

The preloaded Northstar scenario is labelled sample data, not a Hindsight result. Its first conversation requests a signed export; the second shows the deadline missed and security review still open. The Memory Center shows those story beats as sample-only until actual live Hindsight recall results are returned.

Live recording, DOCX parsing, calendar synchronization, and CRM integration are not claimed. The provided PostgreSQL DSN and external provider credentials are stored as Manus protected secrets; the PostgreSQL handshake and empty S3 multipart start/abort were verified. The replacement Groq model, real file-part transfer/CORS, and full transcription/notes flow still need a user-initiated live validation. Manus OAuth settings are supplied by the managed runtime.
