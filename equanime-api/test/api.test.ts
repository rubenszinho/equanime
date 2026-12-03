import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import sample from "./fixtures/lattes-sample.xml?raw";
import { createApp } from "../src/app";
import { runAnalysis } from "../src/pipeline";
import { latin1 } from "./helpers";

const academic = {
	candidate: { name: "João da Silva", lattes_url: "http://lattes.cnpq.br/1111111111111111" },
	advisor: { name: "Maria Souza", lattes_url: "http://lattes.cnpq.br/2222222222222222" },
	work_title: "Métodos de Inteligência Artificial",
	reviewers: [
		{ name: "Carlos Pereira", lattes_url: "http://lattes.cnpq.br/3333333333333333", role: "titular" },
		{ name: "Ana Santos", lattes_url: "http://lattes.cnpq.br/4444444444444444", role: "titular" },
		{ name: "Pedro Oliveira", lattes_url: "http://lattes.cnpq.br/5555555555555555", role: "suplente" },
		{ name: "Clara Nunes", lattes_url: "http://lattes.cnpq.br/6666666666666666", role: "suplente" },
	],
};

async function post(body: unknown, headers: Record<string, string> = {}) {
	return SELF.fetch("https://equanime.test/analises", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

describe("analysis API", () => {
	it("publishes an LLM-oriented OpenAPI document", async () => {
		const response = await SELF.fetch("https://equanime.test/openapi.json");
		const spec = await response.json<{ paths: Record<string, unknown>; info: { description: string } }>();
		expect(spec.paths["/analises"]).toBeTruthy();
		expect(spec.paths["/analises/{analysis_id}"]).toBeTruthy();
		expect(spec.paths["/analises/{analysis_id}/relatorio.pdf"]).toBeTruthy();
		expect(spec.info.description).toContain("POST /analises");
		expect(spec.paths["/analises/{analysis_id}/reprocessar"]).toBeTruthy();
		expect(spec.paths["/curriculos"]).toBeUndefined();
		expect(spec.paths["/documentos"]).toBeTruthy();
	});

	it("runs the academic workflow body and returns evidence plus PDF", async () => {
		const createdResponse = await post(academic);
		expect(createdResponse.status).toBe(202);
		const created = await createdResponse.json<{ analysis_id: string; status: string; type: string }>();
		expect(created.status).toBe("pending");
		expect(created.type).toBe("academic");
		await runAnalysis(env, created.analysis_id);
		const result = await (await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}`)).json<{
			status: string;
			assistant_summary: string;
			summary: { potential_conflict: number; without_identified_conflict: number };
			reviewers: Array<{ status: string; checks: { coauthorship: { evidence: unknown[] } } }>;
			report_url: string;
		}>();
		expect(result.status).toBe("completed");
		expect(result.summary.potential_conflict).toBe(3);
		expect(result.summary.without_identified_conflict).toBe(1);
		expect(result.assistant_summary).toContain("João da Silva");
		expect(result.reviewers.some((reviewer) => reviewer.checks.coauthorship.evidence.length > 0)).toBe(true);
		const pdf = await SELF.fetch(`https://equanime.test${result.report_url}`);
		expect(pdf.status).toBe(200);
		expect(new TextDecoder().decode(new Uint8Array(await pdf.arrayBuffer()).slice(0, 4))).toBe("%PDF");
	});

	it("uses a selection report when no advisor is informed", async () => {
		const { advisor: _advisor, ...selection } = academic;
		const created = await (await post(selection)).json<{ analysis_id: string }>();
		await runAnalysis(env, created.analysis_id);
		const result = await (await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}`)).json<{ type: string; reviewers: Array<{ checks: { recent_advisor_relationship: { applicable: boolean } } }> }>();
		expect(result.type).toBe("selection");
		expect(result.reviewers.every((reviewer) => reviewer.checks.recent_advisor_relationship.applicable === false)).toBe(true);
	});

	it("rejects invalid, duplicate and self-review requests and replays idempotency", async () => {
		expect((await post({ ...academic, candidate: { ...academic.candidate, lattes_url: "https://example.com/nope" } })).status).toBe(400);
		expect((await post({ ...academic, reviewers: [academic.reviewers[0], academic.reviewers[0]] })).status).toBe(400);
		expect((await post({ ...academic, reviewers: [{ ...academic.candidate, role: "titular" }] })).status).toBe(400);
		const first = await post(academic, { "idempotency-key": "same-board" });
		const second = await post(academic, { "idempotency-key": "same-board" });
		expect(second.status).toBe(200);
		expect((await second.json<{ analysis_id: string }>()).analysis_id).toBe((await first.json<{ analysis_id: string }>()).analysis_id);
		expect((await post({ ...academic, work_title: "Outro título" }, { "idempotency-key": "same-board" })).status).toBe(409);
	});

	it("marks a CV no source could read as inconclusive, never as no conflict, and suggests running it again", async () => {
		const board = {
			candidate: academic.candidate,
			advisor: academic.advisor,
			reviewers: [{ name: "Rita Gomes", lattes_url: "http://lattes.cnpq.br/9999999999999999", role: "titular" }],
		};
		const created = await (await post(board)).json<{ analysis_id: string }>();
		await runAnalysis(env, created.analysis_id);
		type View = { status: string; needs_retry: boolean; web_url: string; assistant_summary: string; reviewers: Array<{ status: string; reviewer: { collection_status: string } }> };
		const view = await (await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}`)).json<View>();
		expect(view.status).toBe("completed_with_warnings");
		expect(view.needs_retry).toBe(true);
		expect(view.web_url).toBe(`https://equanime.test/analises/${created.analysis_id}`);
		expect(view.reviewers[0]).toMatchObject({ status: "inconclusive", reviewer: { collection_status: "unavailable" } });
		expect(JSON.stringify(view)).not.toMatch(/XML/);
	});

	it("never fails an analysis because the collector is down, and reads it all when run again", async () => {
		const created = await (await post(academic)).json<{ analysis_id: string }>();
		const down = { ...env, COLLECTOR_MODE: "http", COLLECTOR_URL: "http://127.0.0.1:9", COLLECTOR_TOKEN: "token" } as CloudflareBindings;
		await runAnalysis(down, created.analysis_id);
		type View = { status: string; needs_retry: boolean; summary: { inconclusive: number } };
		const result = await (await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}`)).json<View>();
		expect(result.status).toBe("completed_with_warnings");
		expect(result.needs_retry).toBe(true);
		expect(result.summary.inconclusive).toBe(4);
		// Run again (no body needed) once the collector is back.
		expect((await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}/reprocessar`, { method: "POST" })).status).toBe(202);
		await runAnalysis(env, created.analysis_id);
		const after = await (await SELF.fetch(`https://equanime.test/analises/${created.analysis_id}`)).json<View>();
		expect(after.status).toBe("completed");
		expect(after.needs_retry).toBe(false);
	});

	it("keeps each caller's analyses to themselves", async () => {
		const app = createApp();
		const secured = { ...env, AUTH_MODE: "accounts", OPENWEBUI_KEY: "integration-key" } as CloudflareBindings;
		const call = async (path: string, init: RequestInit = {}) => {
			const ctx = createExecutionContext();
			const response = await app.fetch(new Request(`https://equanime.test${path}`, init), secured, ctx);
			await waitOnExecutionContext(ctx);
			return response;
		};
		expect((await call("/openapi.json")).status).toBe(200);
		expect((await call("/analises", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(academic) })).status).toBe(401);
		expect((await call("/analises", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: JSON.stringify(academic) })).status).toBe(401);
		const mine = await call("/analises", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer integration-key" }, body: JSON.stringify(academic) });
		expect(mine.status).toBe(202);
		const { analysis_id } = await mine.json<{ analysis_id: string }>();
		expect((await call(`/analises/${analysis_id}`, { headers: { authorization: "Bearer integration-key" } })).status).toBe(200);
		// Created by someone else (the dev actor): looks missing.
		const other = await (await post(academic)).json<{ analysis_id: string }>();
		expect((await call(`/analises/${other.analysis_id}`, { headers: { authorization: "Bearer integration-key" } })).status).toBe(404);
		expect((await call(`/analises/${other.analysis_id}/relatorio.pdf`, { headers: { authorization: "Bearer integration-key" } })).status).toBe(404);
	});

	it("lets an institutional system act for its own users, within its domains", async () => {
		const app = createApp();
		const secured = { ...env, AUTH_MODE: "accounts", ALLOWED_DOMAINS: "usp.br", FREE_DOMAINS: "usp.br" } as CloudflareBindings;
		const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("eqk_test")))].map((b) => b.toString(16).padStart(2, "0")).join("");
		await env.DB.prepare("INSERT OR IGNORE INTO integrations (hash, name, domains, created) VALUES (?, 'usp', 'usp.br', '2026-12-03')").bind(hash).run();
		const call = async (path: string, person?: string, key = "eqk_test", body?: unknown) => {
			const ctx = createExecutionContext();
			const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${key}`, ...(person ? { "x-equanime-person": person } : {}) };
			const response = await app.fetch(new Request(`https://equanime.test${path}`, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined }), secured, ctx);
			await waitOnExecutionContext(ctx);
			return response;
		};
		expect((await call("/analises", undefined, "eqk_test", academic)).status).toBe(401);
		expect((await call("/analises", "someone@gmail.com", "eqk_test", academic)).status).toBe(401);
		expect((await call("/analises", "prof@icmc.usp.br", "eqk_wrong", academic)).status).toBe(401);
		const created = await call("/analises", "prof@icmc.usp.br", "eqk_test", academic);
		expect(created.status).toBe(202);
		const { analysis_id } = await created.json<{ analysis_id: string }>();
		expect((await call(`/analises/${analysis_id}`, "prof@icmc.usp.br")).status).toBe(200);
		expect((await call(`/analises/${analysis_id}`, "other@usp.br")).status).toBe(404);
		const owner = await env.DB.prepare("SELECT actor FROM analyses WHERE id = ?").bind(analysis_id).first<{ actor: string }>();
		expect(owner?.actor).toBe("prof@icmc.usp.br");
		// The key sees only what it created: not the person's own analyses, nor their documents.
		const ownCtx = createExecutionContext();
		const own = await app.fetch(new Request("https://equanime.test/analises", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer agent-key", "x-equanime-person": "prof@icmc.usp.br" }, body: JSON.stringify(academic) }), { ...secured, AGENT_KEY: "agent-key" } as CloudflareBindings, ownCtx);
		await waitOnExecutionContext(ownCtx);
		const ownId = (await own.json<{ analysis_id: string }>()).analysis_id;
		expect((await call(`/analises/${ownId}`, "prof@icmc.usp.br")).status).toBe(404);
		const listed = await (await call("/analises", "prof@icmc.usp.br")).json<{ analyses: Array<{ analysis_id: string; share_url: string | null }> }>();
		expect(listed.analyses.map((item) => item.analysis_id)).toEqual([analysis_id]);
		expect((await call("/documentos", "prof@icmc.usp.br")).status).toBe(404);
		// A read-only link opens without any credential; the person's own analyses have none.
		const shown = await (await call(`/analises/${analysis_id}`, "prof@icmc.usp.br")).json<{ share_url: string | null }>();
		const token = shown.share_url?.split("/compartilhada/")[1] ?? "";
		expect(token.length).toBeGreaterThanOrEqual(32);
		const open = async (path: string) => {
			const ctx = createExecutionContext();
			const response = await app.fetch(new Request(`https://equanime.test${path}`), secured, ctx);
			await waitOnExecutionContext(ctx);
			return response;
		};
		const shared = await open(`/compartilhadas/${token}`);
		expect(shared.status).toBe(200);
		expect((await shared.json<{ analysis_id: string }>()).analysis_id).toBe(analysis_id);
		expect((await open(`/compartilhadas/${"x".repeat(43)}`)).status).toBe(404);
		expect((await open("/compartilhadas/short")).status).toBe(401);
		await env.DB.prepare("UPDATE integrations SET revoked = '2026-12-03' WHERE hash = ?").bind(hash).run();
		expect((await call(`/analises/${analysis_id}`, "prof@icmc.usp.br")).status).toBe(401);
	});

	it("lets the agent act for the person it talks to, and lists their analyses", async () => {
		const app = createApp();
		const secured = { ...env, AUTH_MODE: "accounts", AGENT_KEY: "agent-key" } as CloudflareBindings;
		const call = async (path: string, init: RequestInit = {}) => {
			const ctx = createExecutionContext();
			const response = await app.fetch(new Request(`https://equanime.test${path}`, init), secured, ctx);
			await waitOnExecutionContext(ctx);
			return response;
		};
		const as = (person?: string, key = "agent-key") => ({ "content-type": "application/json", authorization: `Bearer ${key}`, ...(person ? { "x-equanime-person": person } : {}) });
		// The person header means nothing without the agent's key, and the key needs a person.
		expect((await call("/analises", { headers: as("ana@usp.br", "wrong") })).status).toBe(401);
		expect((await call("/analises", { headers: as() })).status).toBe(401);
		expect((await call("/analises", { headers: as("not a person") })).status).toBe(401);
		const created = await call("/analises", { method: "POST", headers: as("Ana@USP.br"), body: JSON.stringify(academic) });
		expect(created.status).toBe(202);
		const { analysis_id } = await created.json<{ analysis_id: string }>();
		const mine = await (await call("/analises", { headers: as("ana@usp.br") })).json<{ analyses: Array<{ analysis_id: string; candidate_name: string; web_url: string }> }>();
		expect(mine.analyses.map((item) => item.analysis_id)).toEqual([analysis_id]);
		expect(mine.analyses[0].candidate_name).toBe("João da Silva");
		expect(mine.analyses[0].web_url).toBe(`https://equanime.test/analises/${analysis_id}`);
		expect((await call(`/analises/${analysis_id}`, { headers: as("ana@usp.br") })).status).toBe(200);
		// Another person through the same agent sees nothing of Ana's.
		expect((await call(`/analises/${analysis_id}`, { headers: as("rubry:visitor-1") })).status).toBe(404);
		expect((await (await call("/analises", { headers: as("rubry:visitor-1") })).json<{ analyses: unknown[] }>()).analyses).toEqual([]);
	});

	it("keeps an attached document for the person who sent it only", async () => {
		const app = createApp();
		const secured = { ...env, AUTH_MODE: "accounts", AGENT_KEY: "agent-key" } as CloudflareBindings;
		const call = async (path: string, person: string, body?: FormData) => {
			const ctx = createExecutionContext();
			const response = await app.fetch(
				new Request(`https://equanime.test${path}`, { method: body ? "POST" : "GET", body, headers: { authorization: "Bearer agent-key", "x-equanime-person": person } }),
				secured,
				ctx,
			);
			await waitOnExecutionContext(ctx);
			return response;
		};
		const form = (name: string, text: string) => {
			const data = new FormData();
			data.set("file", new File([text], name));
			return data;
		};
		const sent = await call("/documentos", "ana@usp.br", form("edital.pdf", "%PDF-1.4 banca"));
		expect(sent.status).toBe(201);
		const doc = await sent.json<{ document_ref: string; name: string; content_type: string }>();
		expect(doc).toMatchObject({ name: "edital.pdf", content_type: "application/pdf" });
		const file = await call(`/documentos/${doc.document_ref}/arquivo`, "ana@usp.br");
		expect(file.status).toBe(200);
		expect(await file.text()).toBe("%PDF-1.4 banca");
		expect((await call(`/documentos/${doc.document_ref}/arquivo`, "rubry:visitor-1")).status).toBe(404);
		expect((await call("/documentos", "ana@usp.br", form("virus.exe", "MZ"))).status).toBe(400);
	});
});
