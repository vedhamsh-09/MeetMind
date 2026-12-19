# MeetMind — Product Requirements

## Required stack
The product must use React + TypeScript for the frontend, Python + FastAPI for application services, Groq for language-model analysis, Hindsight for persistent memory, and PostgreSQL for application persistence. Groq, Hindsight, and PostgreSQL credentials are server-side secrets only. The generated experience must not expose provider keys or pretend that an unconfigured provider is connected.

The initialized Manus web template uses an Express/tRPC gateway and provides a MySQL-compatible managed database, not PostgreSQL. The gateway is retained only for its existing Manus OAuth/authentication and tRPC transport. FastAPI owns application intelligence and PostgreSQL access. PostgreSQL must be an external DSN (`MEETMIND_PG_URL`); the current managed MySQL resource must not be misrepresented as PostgreSQL.

## User experience
MeetMind is an enterprise meeting-intelligence workspace for decisions, requirements, commitments, deadlines, client context, and follow-through across multiple conversations. Its responsive interface offers Overview, Meetings, AI Assistant, Memory Center, Decisions & Action Items, Contacts, Analytics, and Settings; dark and light themes; global search; meeting creation; status and source badges; and clear loading, failure, and empty states.

Users can create meeting drafts with title, people, date, description, pasted notes/transcript, text/PDF transcripts, or audio/video recordings. An authenticated user's explicit recording upload must trigger transcription and evidence-bounded notes from that recording; save the transcript before notes generation so a notes failure never discards it, and keep any saved transcript visible with a clear retry path. The UI must not claim live recording, calendar sync, DOCX parsing, CRM sync, or features that have not been built. Upload and analysis may use the external Groq account allowance; never call paid providers automatically on page load, build, or tests. The assistant uses Hindsight `reflect`; the Memory Center uses Hindsight `recall`; Hindsight retention follows an explicit user-initiated upload or analysis action and only counts as successful when Hindsight confirms it. Generated answers must show source memories when returned and must never invent Hindsight results.

The Northstar repeat-meeting storyline is clearly marked sample content: the first conversation sets a signed export target; the second demonstrates the missed deadline and unresolved security review; the upcoming meeting brief explains what to carry forward. It must never be presented as data retrieved from Hindsight.

## Persistence and safety
When PostgreSQL is connected, FastAPI persists each authenticated user's workspace and media-job results in PostgreSQL tables keyed by account ID. Until then, drafts and action state use this browser's local storage, with the limitation displayed in Settings. Transcripts are bounded and handled server-side. No AI operation or provider billing occurs automatically during page load, build, or tests; Groq requests do not automatically retry.

## Current integration state
Groq is configured by `GROQ_API_KEY`; Hindsight uses `HINDSIGHT_API_KEY` and optional `HINDSIGHT_API_URL`; PostgreSQL uses `MEETMIND_PG_URL`; private media storage uses the `S3_*` protected values. The requested keys have been saved as Manus protected secrets. A configured value is not proof of provider reachability, permissions, or bucket CORS; the app must continue to report connection readiness truthfully and avoid live provider calls on page load or during builds/tests.
