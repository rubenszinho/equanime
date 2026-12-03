# Data

| Where | What | Kept |
|---|---|---|
| D1 `equanime` | analyses, participants, reviewer results, evidence, events, model calls, documents attached in the chat, and CVs uploaded before 2026-12-02 (`uploads`, no longer written) (`migrations/`) | `RETENTION_DAYS` (90), daily cron `src/retention.ts`; each analysis shows its `expires_at` |
| D1 `equanime` (accounts, `0004_accounts.sql`) | `users` (email, name, PBKDF2 password), `sessions` (token hash), `codes` (HMAC, 10 min), `usage` (daily limits), `wallets` (credits), `ledger` (grant/charge/refund) | until the account is deleted (`DELETE /conta`: also its analyses, uploads, documents; the ledger stays) |
| D1 `equanime-agent-memory` | the web chat's conversations (Mastra Memory); 50 per person, oldest deleted | until deleted in the chat or pushed out by newer ones |
| R2 `equanime-evidence` | `analyses/<id>/curricula/*.json` snapshots, `analyses/<id>/relatorio.pdf`, `uploads/<id>` XML/ZIP sent before 2026-12-02 (purged with time), `documents/<id>` documents attached in the chat | same window |
| Collector volume `jobs` | SQLite queue: name, Lattes URL, result | finished jobs deleted after a day |

Personal data: names and Lattes URLs given by the user, and the public CV content.
Each analysis and document belongs to the caller that created it (`actor`: the account's email,
`rubry:<code>`/`openwebui:<email>` through the agent, `service:openwebui` for every OpenWebUI user, or the
institutional email an integration names in `X-Equanime-Person`). D1 `integrations` keeps only the SHA-256 of each integration key;
`analyses.via` names the integration that created one (it sees only those), and `analyses.share` is the
token of its read-only link (`share_url`, no account needed), deleted with the analysis.
Analyses made before accounts (owned by the Access email) belong to whoever registers that email. Logs carry a 12-character hash of the actor.
The landing page's "Dados e limites" section states this; change it with the code.
