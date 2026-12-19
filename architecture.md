# MeetMind — Architecture and Design

## Required application stack
- Frontend: React, TypeScript, Vite, Tailwind, Lucide, Recharts, and Framer Motion-capable CSS transitions.
- Application backend: Python FastAPI. This owns validation, Groq requests, Hindsight retain/recall/reflect calls, and PostgreSQL workspace persistence.
- Groq: server-only OpenAI-compatible chat completions, defaulting to the production replacement `openai/gpt-oss-120b` for retired `llama-3.3-70b-versatile`. User-initiated recording uploads trigger chunked Whisper transcription followed by one notes-generation request; retries are not automatic.
- Hindsight: server-only REST client. Authenticated users map to separate memory banks; service results and their citations are shown as live data, never fabricated.
- PostgreSQL: external user-supplied PostgreSQL configured using `MEETMIND_PG_URL`; data is keyed by the authenticated application user.

The managed project supplies the public Node/Express gateway, Manus OAuth environment, and a MySQL-compatible database for OAuth user profiles. The gateway remains an authentication-aware tRPC adapter; AI and workspace persistence execute in the private FastAPI service at loopback port 8011. The app uses the separate, protected `MEETMIND_PG_URL` DSN for PostgreSQL workspace data and never treats the managed MySQL database as PostgreSQL. FastAPI creates the per-user `meetmind_workspaces` table additively when the external connection is available.

## Memory operations
A manual meeting analysis requires an authenticated tRPC call, validated transcript text, and a configured Groq key. A user-initiated media upload also triggers transcription and notes generation; FastAPI persists the transcript before generating notes, so a notes failure does not discard source text. If Hindsight is configured, it may retain the conversation and analysis after that explicit upload or analysis action. Hindsight failures are reported separately from analysis success. The assistant uses Hindsight `reflect` and reports returned supporting facts; the Memory Center uses Hindsight `recall` and only renders actual returned facts. No AI calls run automatically on app load or during build/test verification.

## Design direction
**Chosen style: Quiet executive intelligence.** A restrained enterprise control-room aesthetic with a calm dark-first palette (`#080D18`, `#0D1423`, `#121C2D`), soft violet intelligence accent (`#8B7CFF`), and cyan retrieval accent (`#39C6D8`). Light mode uses warm off-white surfaces and dark ink. Mint, amber, and coral encode status rather than decoration.

Navigation is a persistent collapsible rail beside an editorial dashboard canvas. Distinctive motifs are a paired violet/cyan speech-mark logo, small sample/live source badges, and a timeline thread linking meetings to decisions. Interaction is direct, reversible, and source-aware. Motion is brief and respects reduced-motion preferences. Inter/system sans-serif carries interface text; clear headings and restrained mono numerals distinguish metrics. The brand promise is meeting intelligence that keeps context across repeat conversations: composed, perceptive, accountable. Voice is direct and evidence-minded: “The pattern is in the follow-through.” and “Bring the last conversation into the next one.”

## Runtime
The Node gateway serves Preview on port 3000 and starts the private FastAPI worker on loopback port 8011. The production container installs the pinned Python requirements and Node dependencies, builds Vite assets, and starts the gateway; gateway-managed OAuth remains in place. Route manifest: `/` and `/404`.
