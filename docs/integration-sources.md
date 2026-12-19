# Verified integration references

- Groq API reference: https://console.groq.com/docs/api-reference — chat completions uses `POST https://api.groq.com/openai/v1/chat/completions`, Bearer API key, and requires a model ID and messages. Default to `openai/gpt-oss-120b`, Groq's recommended production replacement for `llama-3.3-70b-versatile` (retired for developer-tier traffic on 2026-08-16); verify model availability at https://console.groq.com/docs/models. An explicit recording upload triggers transcription and notes generation; manual analysis is also explicit. Provider retries are disabled.
- Hindsight API quickstart: https://hindsight.ai/oss/developer/api/quickstart — official API supports `retain`, `recall`, and `reflect` operations; Cloud base URL is `https://api.hindsight.ai` and authentication uses a Bearer key.
- Hindsight retain contract: https://hindsight.ai/oss/developer/api/retain — retain an item with content, context and document ID, then show retention success only after the service acknowledges it.
- Hindsight recall contract: https://hindsight.ai/oss/developer/api/recall — recall returns ranked facts with source metadata.
- Hindsight reflect contract: https://hindsight.ai/oss/developer/api/reflect — reflect accepts a query and returns text; `based_on.memories` can provide cited source facts.
- Hindsight memory banks: https://hindsight.ai/oss/developer/api/memory-banks — banks are isolated, are automatically created by first writes, and reads of non-existent banks return 404.
- Hindsight Cloud integration: https://docs.hindsight.ai/cloud/api-integration/ — Cloud keys are shown once and all API calls use `Authorization: Bearer ...`.
- Manus managed database contract: `/home/ubuntu/skills/webdev/references/database.md` — this selected project database is MySQL-compatible; the app uses a separate external PostgreSQL connection (`MEETMIND_PG_URL`) as required by the user.
