# Equânime API

Cloudflare Worker (Hono + Zod OpenAPI) that takes a board, reads the Lattes CVs, applies
the three conflict rules and stores a PDF. `GET /openapi.json` is what OpenWebUI imports.

| Route | What |
|---|---|
| `GET /analises` | The caller's own analyses, newest first (20) |
| `POST /analises` | Start an analysis (candidate, reviewers; advisor and title optional) |
| `GET /analises/{id}` | Status, verdicts per reviewer, evidence, limitations, `needs_retry`, `web_url`, `expires_at` |
| `GET /analises/{id}/relatorio.pdf` | The report |
| `POST /analises/{id}/reprocessar` | Run again (reads the CVs from CNPq again; free) |
| `POST /documentos` | Upload a document about a board (edital, minutes: PDF, Word, ODT, spreadsheet, CSV, text; 10 MB) for the assistant to read; never feeds the rules |
| `GET /documentos/{id}/arquivo` | That document, for the person who sent it |

Where CVs come from (`COLLECTOR_MODE`): `http` asks equanime-collector (CNPq's institutional
extractor, then CNPq's public search), `none` reads nothing, `fixture` uses `../fixtures/curricula.json`.
A CV no source could read is `unavailable`: its reviewer is inconclusive, never "no conflict", and
`needs_retry` tells the caller to run the analysis again a few minutes later.

## Local development

Node 24 (`export PATH=$HOME/.local/share/mise/installs/node/24.16.0/bin:$PATH`).

```bash
npm install
cp .dev.vars.example .dev.vars        # AUTH_MODE=dev, fixtures, inline execution
npx wrangler d1 migrations apply DB --local
npx wrangler dev --port 8787
npm run typecheck && npm test
```

`wrangler.jsonc` is production; tests override it in `vitest.config.ts`, local dev in `.dev.vars`.
Run `npm run cf-typegen` after changing a binding (`worker-configuration.d.ts` is committed).

## Auth

- Web users: an Equânime account (`/conta/*`, `src/routes/conta.ts`); the web Worker sends
  `Bearer <WEB_KEY>` and `X-Equanime-Session` (the token from its cookie). Only it calls `/conta/acesso`.
- Credits: `FREE_DOMAINS` are unlimited; other accounts spend one credit per reviewer (402 when short).
  `ADMINS` (secret, comma-separated emails) use `GET /admin/usuarios` and `POST /admin/creditos`.
- OpenWebUI: `Authorization: Bearer <OPENWEBUI_KEY>`.
- Institutional systems (e.g. USP's board registry): `Bearer <integration key>` plus `X-Equanime-Person`,
  the institutional email of who asked. The analysis belongs to that email (seen in their account,
  charged like theirs); the email must be in the integration's `domains` and allowed to sign in.
  The key sees only the analyses it created (`analyses.via`), never the person's own or their
  chat documents. Each of its analyses gets `share_url`: a read-only link (`/compartilhada/<token>`
  on the web, `GET /compartilhadas/<token>` here) that opens without an account until the analysis is purged.
  Keys live in D1 `integrations` (SHA-256 only). Create one:
  `KEY=eqk_$(openssl rand -hex 32)`; insert `hash = sha256(KEY)`, `name`, `domains` with
  `npx wrangler d1 execute DB --remote --command "INSERT INTO integrations …"`; save KEY in Infisical
  (`/equanime-integrations/<NAME>`). Revoke: `UPDATE integrations SET revoked = datetime('now') WHERE name = …`.
- The assistant (`equanime-agent`): `Bearer <AGENT_KEY>` plus `X-Equanime-Person`, the person it acts for; the header means nothing without the key.
- Each analysis, PDF, upload and document belongs to its caller; others get 404.

Assistant prompt: `openwebui/analise-de-banca.md`. Acceptance with ICMC: `docs/cortex-validation.md`.
