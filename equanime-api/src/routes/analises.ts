import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { owns, type Actor } from "../auth";
import { parseLattes, canonicalJson, deterministicId, sha256 } from "../normalize";
import { countRecent, findByIdempotency, getAnalysis, getShared, insertAnalysis, insertParticipant, listByActor, resetAnalysis } from "../repository";
import { runAnalysis } from "../pipeline";
import { presentAnalysis } from "../present";
import { AnalysisListSchema, AnalysisSchema, CreateAnalysisSchema, ErrorSchema, type CreateAnalysisInput } from "../schemas";
import { logError, logInfo } from "../log";
import { balance, charge, payerFor, refundAnalysis } from "../accounts";
import { expiresAt } from "../retention";
import { envString } from "../settings";

type AppEnv = { Bindings: CloudflareBindings; Variables: { actor: Actor } };

const createRouteDef = createRoute({
	method: "post",
	path: "/analises",
	tags: ["Análises"],
	summary: "Inicia uma análise de conflito de interesses",
	description: "Use este endpoint quando o usuário já tiver informado o candidato, os avaliadores e, se existirem, o orientador e o título. A operação registra a análise, inicia a coleta dos Currículos Lattes e retorna imediatamente. Consulte GET /analises/{analysis_id} até o estado terminal. Não conclua ausência de conflito antes do estado completed ou completed_with_warnings.",
	request: {
		body: {
			content: { "application/json": { schema: CreateAnalysisSchema } },
			required: true,
		},
		headers: z.object({
			"idempotency-key": z.string().optional().openapi({ description: "Chave opcional para repetir com segurança a mesma solicitação." }),
		}),
	},
	responses: {
		202: { description: "Análise aceita e em processamento.", content: { "application/json": { schema: AnalysisSchema } } },
		200: { description: "A mesma chave de idempotência já possuía esta análise.", content: { "application/json": { schema: AnalysisSchema } } },
		400: { description: "Os dados da banca são inválidos. A mensagem diz o que corrigir.", content: { "application/json": { schema: ErrorSchema } } },
		401: { description: "Credencial ausente ou inválida.", content: { "application/json": { schema: ErrorSchema } } },
		402: { description: "A conta não tem créditos suficientes (1 por avaliador). Contas de instituições conveniadas, como a USP, não usam créditos. Diga ao usuário quantos créditos faltam e que ele pode pedir mais em web_url/conta.", content: { "application/json": { schema: ErrorSchema } } },
		409: { description: "A chave de idempotência foi reutilizada com dados diferentes.", content: { "application/json": { schema: ErrorSchema } } },
		429: { description: "Limite de análises do solicitante foi atingido.", content: { "application/json": { schema: ErrorSchema } } },
		404: { description: "A análise registrada não pôde ser relida.", content: { "application/json": { schema: ErrorSchema } } },
	},
});

const listRouteDef = createRoute({
	method: "get",
	path: "/analises",
	tags: ["Análises"],
	summary: "Lista as análises do solicitante",
	description: "Use quando o usuário pedir as análises que já fez. Retorna as mais recentes (até 100), da mais nova para a mais antiga, com estado, resumo e expires_at, a data em que a análise e o relatório serão apagados. Lembre o usuário de baixar o PDF antes dessa data. Para o resultado completo de uma delas, consulte GET /analises/{analysis_id}.",
	responses: {
		200: { description: "Análises do solicitante.", content: { "application/json": { schema: AnalysisListSchema } } },
	},
});

const getRouteDef = createRoute({
	method: "get",
	path: "/analises/{analysis_id}",
	tags: ["Análises"],
	summary: "Consulta o andamento e o resultado de uma análise",
	description: "Use este endpoint depois de iniciar a análise. Estados intermediários são pending, collecting_lattes, analyzing e generating_report. Estados terminais são completed, completed_with_warnings e failed. A mensagem explica o estado para o usuário. Quando houver report_url, o PDF pode ser obtido nesse caminho.",
	request: { params: z.object({ analysis_id: z.string().openapi({ description: "Identificador retornado por POST /analises." }) }) },
	responses: {
		200: { description: "Estado atual da análise.", content: { "application/json": { schema: AnalysisSchema } } },
		404: { description: "Análise não encontrada.", content: { "application/json": { schema: ErrorSchema } } },
	},
});

const reportRouteDef = createRoute({
	method: "get",
	path: "/analises/{analysis_id}/relatorio.pdf",
	tags: ["Análises"],
	summary: "Obtém o relatório PDF da análise",
	description: "Use este endpoint somente quando GET /analises/{analysis_id} informar report_url. O retorno é o arquivo PDF para apresentar ao usuário. Se o relatório ainda não existir, aguarde a análise terminar e consulte novamente.",
	request: { params: z.object({ analysis_id: z.string().openapi({ description: "Identificador retornado por POST /analises." }) }) },
	responses: {
		200: { description: "Relatório PDF.", content: { "application/pdf": { schema: z.string() } } },
		404: { description: "Análise não encontrada.", content: { "application/json": { schema: ErrorSchema } } },
		409: { description: "O relatório ainda não está disponível.", content: { "application/json": { schema: ErrorSchema } } },
	},
});

const reprocessRouteDef = createRoute({
	method: "post",
	path: "/analises/{analysis_id}/reprocessar",
	tags: ["Análises"],
	summary: "Executa novamente uma análise concluída",
	description: "Use quando a análise terminou com needs_retry (algum currículo não pôde ser lido) ou falhou. Os mesmos participantes são coletados e analisados de novo, sem custo. Depois, consulte GET /analises/{analysis_id} como na primeira execução.",
	request: {
		params: z.object({ analysis_id: z.string().openapi({ description: "Identificador retornado por POST /analises." }) }),
	},
	responses: {
		202: { description: "A análise voltou para pending.", content: { "application/json": { schema: AnalysisSchema } } },
		404: { description: "Análise não encontrada.", content: { "application/json": { schema: ErrorSchema } } },
		409: { description: "A análise ainda está em andamento.", content: { "application/json": { schema: ErrorSchema } } },
	},
});

const notFound = { status: "error" as const, error_type: "not_found", message: "Análise não encontrada." };

async function start(env: CloudflareBindings, waitUntil: (promise: Promise<unknown>) => void, id: string, instanceId: string): Promise<void> {
	const mode = envString(env, "EXECUTION_MODE");
	if (mode === "workflow") {
		try {
			const instance = await env.ANALYSIS_WORKFLOW.create({ id: instanceId, params: { analysisId: id } });
			await env.DB.prepare("UPDATE analyses SET workflow_instance_id = ? WHERE id = ?").bind(instance.id, id).run();
		} catch (error) {
			logError("workflow_create_failed", { analysis_id: id, error: error instanceof Error ? error.message : "unknown" });
			waitUntil(runAnalysis(env, id));
		}
	} else if (mode === "inline") {
		waitUntil(runAnalysis(env, id));
	}
}

export const analysisRoutes = new OpenAPIHono<AppEnv>();

analysisRoutes.openapi(createRouteDef, async (c) => {
	const actor = c.get("actor");
	const body = c.req.valid("json");
	const maxReviewers = Number(c.env.MAX_REVIEWERS || "12");
	if (body.reviewers.length > maxReviewers) {
		return c.json({ status: "error" as const, error_type: "too_many_reviewers", message: `Informe no máximo ${maxReviewers} avaliadores.` }, 400);
	}
	const people = [body.candidate, body.advisor, ...body.reviewers].filter((person): person is NonNullable<typeof person> => Boolean(person));
	const parsed = people.map((person) => ({ person, lattes: parseLattes(person.lattes_url) }));
	const invalid = parsed.find((item) => !item.lattes.ok);
	if (invalid) return c.json({ status: "error" as const, error_type: "invalid_lattes_url", message: `URL Lattes inválida para ${invalid.person.name}.` }, 400);
	const ids = parsed.map((item) => ("id" in item.lattes ? item.lattes.id : ""));
	const candidateId = ids[0];
	const reviewerIds = ids.slice(body.advisor ? 2 : 1);
	if (reviewerIds.includes(candidateId)) return c.json({ status: "error" as const, error_type: "candidate_is_reviewer", message: "O candidato não pode ser incluído como membro da própria banca." }, 400);
	if (new Set(reviewerIds).size !== reviewerIds.length) return c.json({ status: "error" as const, error_type: "duplicate_reviewer", message: "Há avaliadores duplicados na banca." }, 400);

	const payloadHash = await sha256(canonicalJson(body));
	// Keys are per caller: two callers may pick the same key without seeing each other.
	const idempotencyKey = c.req.header("idempotency-key") ? `${actor.via ? `${actor.via}|` : ""}${actor.id}:${c.req.header("idempotency-key")}` : null;
	if (idempotencyKey) {
		const existing = await findByIdempotency(c.env.DB, actor.id, idempotencyKey);
		if (existing) {
			if (existing.payload_hash !== payloadHash) return c.json({ status: "error" as const, error_type: "idempotency_conflict", message: "A chave de idempotência já foi usada com dados diferentes." }, 409);
			const current = await presentAnalysis(c.env, existing.id);
			if (!current) return c.json(notFound, 404);
			return c.json(current, 200);
		}
	}
	const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
	const recent = await countRecent(c.env.DB, actor.id, since);
	if (recent >= Number(c.env.MAX_ANALYSES_PER_HOUR || "30")) return c.json({ status: "error" as const, error_type: "rate_limited", message: "Limite horário de análises atingido." }, 429);

	const id = idempotencyKey ? await deterministicId(idempotencyKey) : crypto.randomUUID();
	// One credit per reviewer, unless the person's institution is free or the caller is an integration.
	const payer = await payerFor(c.env, actor);
	const cost = body.reviewers.length;
	if (payer.kind === "none") return c.json({ status: "error" as const, error_type: "insufficient_credits", message: "Esta pessoa não tem conta no Equânime. Crie uma conta para receber créditos." }, 402);
	if (payer.kind === "wallet" && !(await charge(c.env.DB, payer.userId, cost, id))) {
		const left = await balance(c.env.DB, payer.userId);
		return c.json({ status: "error" as const, error_type: "insufficient_credits", message: `Você tem ${left} crédito(s); esta análise precisa de ${cost} (1 por avaliador). Peça mais créditos na página da sua conta.` }, 402);
	}
	try {
		await register(c.env, actor, id, idempotencyKey, payloadHash, body);
	} catch (error) {
		await refundAnalysis(c.env.DB, id);
		throw error;
	}
	await start(c.env, (promise) => c.executionCtx.waitUntil(promise), id, id);
	const created = await presentAnalysis(c.env, id);
	if (!created) return c.json(notFound, 404);
	return c.json(created, 202);
});

// 32 random bytes, base64url: the whole credential of a shared link.
function shareToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/[+]/g, "-").replace(/[/]/g, "_").replace(/=+$/, "");
}

async function register(env: CloudflareBindings, actor: Actor, id: string, idempotencyKey: string | null, payloadHash: string, body: CreateAnalysisInput): Promise<void> {
	const now = new Date().toISOString();
	const type = body.advisor ? "academic" : "selection";
	await insertAnalysis(env.DB, {
		id, idempotency_key: idempotencyKey, payload_hash: payloadHash, type, status: "pending",
		message: "A análise foi registrada e aguarda processamento.", work_title: body.work_title ?? null, actor: actor.id,
		assistant_summary: null, summary_json: null, limitations: [], report_key: null, workflow_instance_id: null,
		error_message: null, timings: {}, created_at: now, updated_at: now, completed_at: null,
		via: actor.via ?? null, share: actor.via ? shareToken() : null,
	});
	const rows = [
		{ kind: "candidate" as const, role: null, person: body.candidate },
		...(body.advisor ? [{ kind: "advisor" as const, role: null, person: body.advisor }] : []),
		...body.reviewers.map((person) => ({ kind: "reviewer" as const, role: person.role, person })),
	];
	for (const row of rows) {
		const lattes = parseLattes(row.person.lattes_url);
		await insertParticipant(env.DB, {
			id: crypto.randomUUID(), analysis_id: id, kind: row.kind, reviewer_role: row.role, requested_name: row.person.name,
			detected_name: null, lattes_url: row.person.lattes_url, lattes_id: lattes.ok ? lattes.id : "", collection_status: "pending",
			collection_error: null, consulted_at: null, snapshot_key: null, upload_id: null, warnings: [],
		});
	}
	logInfo("analysis_created", { analysis_id: id, type, curricula_requested: rows.length });
}

analysisRoutes.openapi(listRouteDef, async (c) => {
	const web = envString(c.env, "WEB_URL").replace(/\/$/, "");
	const actor = c.get("actor");
	const rows = await listByActor(c.env.DB, actor.id, 100, actor.via);
	return c.json({
		analyses: rows.map((row) => ({
			analysis_id: row.id,
			type: row.type,
			status: row.status,
			candidate_name: row.candidate_name,
			work_title: row.work_title,
			summary: row.summary_json ? JSON.parse(row.summary_json) : null,
			web_url: web ? `${web}/analises/${row.id}` : null,
			share_url: web && row.share ? `${web}/compartilhada/${row.share}` : null,
			created_at: row.created_at,
			expires_at: expiresAt(c.env, row.created_at),
		})),
	}, 200);
});

analysisRoutes.openapi(getRouteDef, async (c) => {
	const { analysis_id: id } = c.req.valid("param");
	const row = await getAnalysis(c.env.DB, id);
	// Someone else's analysis answers exactly like a missing one.
	if (!row || !owns(c.get("actor"), row.actor, row.via)) return c.json(notFound, 404);
	const analysis = await presentAnalysis(c.env, id);
	if (!analysis) return c.json(notFound, 404);
	return c.json(analysis, 200);
});

analysisRoutes.openapi(reportRouteDef, async (c) => {
	const { analysis_id: id } = c.req.valid("param");
	const analysis = await getAnalysis(c.env.DB, id);
	if (!analysis || !owns(c.get("actor"), analysis.actor, analysis.via)) return c.json(notFound, 404);
	if (!analysis.report_key) return c.json({ status: "error" as const, error_type: "report_not_ready", message: "O relatório ainda não está disponível." }, 409);
	const object = await c.env.EVIDENCE.get(analysis.report_key);
	if (!object) return c.json({ status: "error" as const, error_type: "report_missing", message: "Falha na recuperação do PDF." }, 404);
	return new Response(object.body, {
		headers: {
			"content-type": "application/pdf",
			"content-disposition": `inline; filename="equanime-${id}.pdf"`,
			"cache-control": "private, no-store",
		},
	});
});

analysisRoutes.openapi(reprocessRouteDef, async (c) => {
	const { analysis_id: id } = c.req.valid("param");
	const actor = c.get("actor");
	const analysis = await getAnalysis(c.env.DB, id);
	if (!analysis || !owns(actor, analysis.actor, analysis.via)) return c.json(notFound, 404);
	if (!["completed", "completed_with_warnings", "failed"].includes(analysis.status)) {
		return c.json({ status: "error" as const, error_type: "analysis_running", message: "A análise ainda está em andamento." }, 409);
	}
	await resetAnalysis(c.env.DB, id, new Date().toISOString());
	logInfo("analysis_reprocessed", { analysis_id: id });
	await start(c.env, (promise) => c.executionCtx.waitUntil(promise), id, `${id}-${Date.now()}`);
	const current = await presentAnalysis(c.env, id);
	if (!current) return c.json(notFound, 404);
	return c.json(current, 202);
});

// Read-only shared links (share_url): the token is the credential. Not in the OpenAPI spec: the
// web app calls these for people who open the link without an account.
analysisRoutes.get("/compartilhadas/:token", async (c) => {
	const analysis = await getShared(c.env.DB, c.req.param("token"));
	const presented = analysis ? await presentAnalysis(c.env, analysis.id) : null;
	if (!presented) return c.json(notFound, 404);
	return c.json({ ...presented, report_url: presented.report_url ? `/compartilhadas/${analysis!.share}/relatorio.pdf` : null }, 200);
});

analysisRoutes.get("/compartilhadas/:token/relatorio.pdf", async (c) => {
	const analysis = await getShared(c.env.DB, c.req.param("token"));
	if (!analysis) return c.json(notFound, 404);
	if (!analysis.report_key) return c.json({ status: "error" as const, error_type: "report_not_ready", message: "O relatório ainda não está disponível." }, 409);
	const object = await c.env.EVIDENCE.get(analysis.report_key);
	if (!object) return c.json({ status: "error" as const, error_type: "report_missing", message: "Falha na recuperação do PDF." }, 404);
	return new Response(object.body, {
		headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="equanime-${analysis.id}.pdf"`, "cache-control": "private, no-store" },
	});
});
