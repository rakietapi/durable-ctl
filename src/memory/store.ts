// Team memory on Postgres.
// - core: a few short facts rendered into every agent's system prompt (budgeted, rarely changes → prompt cache stays warm)
// - recall: everything else, found on demand by hybrid search (full-text pt + trigram + pgvector, fused with RRF)
import { type Db, migrate } from "./db.ts";
import type { Embedder } from "./embed.ts";

export type Memory = {
	id: number;
	core: boolean;
	agent: string | null;
	topic: string | null;
	content: string;
	tags: string[];
	created_at: Date;
	updated_at: Date;
};

export type Hit = Memory & { score: number; via: string[] };

export type RememberInput = {
	content: string;
	topic?: string;
	tags?: string[];
	/** Core facts are in every prompt: who the person is, standing conventions. */
	core?: boolean;
	/** Author; for core facts, `coreScope: "agent"` makes it this agent's only. */
	agent?: string;
	coreScope?: "team" | "agent";
	/** Replace (archive) this memory with the new content. */
	replaces?: number;
	source?: string;
};

export type RememberResult =
	| { kind: "saved"; id: number; replaced?: number; embedded: boolean; similar: Memory[] }
	| { kind: "duplicate"; existing: Memory; similarity: number }
	| { kind: "over_budget"; used: number; budget: number; entries: Memory[] }
	| { kind: "not_found"; id: number };

const RRF_K = 60;
const CANDIDATES = 40;
/** Cosine distance under which a vector hit counts at all (embeddinggemma: unrelated text sits around 0.7+). */
const MAX_VECTOR_DISTANCE = 0.62;
/** Near-duplicate thresholds for remember(). */
const DUP_VECTOR_SIMILARITY = 0.9;
/** Saved, but the agent is shown these and asked to archive what became obsolete. */
const SIMILAR_VECTOR_SIMILARITY = 0.8;
const DUP_TRIGRAM_SIMILARITY = 0.8;

const vectorLiteral = (v: number[]) => `[${v.join(",")}]`;

export class MemoryStore {
	readonly db: Db;
	readonly embedder: Embedder;
	readonly coreBudget: number;
	#coreVersion = 0;
	#docFreq: { at: number; total: number; freq: Map<string, number> } | undefined;

	constructor(db: Db, embedder: Embedder, options: { coreBudget: number }) {
		this.db = db;
		this.embedder = embedder;
		this.coreBudget = options.coreBudget;
	}

	async init(): Promise<void> {
		await migrate(this.db, this.embedder.dim);
	}

	/** Bumps when core memory changes; the prompt section re-reads only then. */
	get coreVersion(): number {
		return this.#coreVersion;
	}

	async core(agent: string): Promise<Memory[]> {
		const { rows } = await this.db.query<Memory>(
			`SELECT * FROM memories WHERE core AND archived_at IS NULL AND (agent IS NULL OR agent = $1) ORDER BY agent NULLS FIRST, id`,
			[agent],
		);
		return rows;
	}

	async remember(input: RememberInput): Promise<RememberResult> {
		const content = input.content.trim();
		const tags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))];
		const core = input.core === true;
		const coreAgent = core && input.coreScope === "agent" ? (input.agent ?? null) : null;
		const owner = core ? coreAgent : (input.agent ?? null);

		if (input.replaces !== undefined) {
			const { rowCount } = await this.db.query("SELECT 1 FROM memories WHERE id = $1 AND archived_at IS NULL", [input.replaces]);
			if (!rowCount) return { kind: "not_found", id: input.replaces };
		}
		const [vector] = (await this.embedder.documents([[input.topic, content].filter(Boolean).join("\n")])) ?? [];

		// Near duplicates of live memories (other than the one being replaced).
		let similar: Memory[] = [];
		{
			const { rows } = await this.db.query<Memory & { sim: number; vsim: number }>(
				`SELECT *, similarity(content, $1) AS sim, ${vector ? "1 - (embedding <=> $2::vector)" : "0"} AS vsim
				   FROM memories
				  WHERE archived_at IS NULL AND id IS DISTINCT FROM $${vector ? 4 : 2}::bigint
				    AND (content % $1 ${vector ? "OR embedding <=> $2::vector < $3" : ""})
				  ORDER BY greatest(similarity(content, $1), ${vector ? "1 - (embedding <=> $2::vector)" : "0"}) DESC LIMIT 4`,
				vector
					? [content, vectorLiteral(vector), 1 - SIMILAR_VECTOR_SIMILARITY, input.replaces ?? null]
					: [content, input.replaces ?? null],
			);
			const top = rows[0];
			if (input.replaces === undefined && top && (Number(top.vsim) >= DUP_VECTOR_SIMILARITY || Number(top.sim) >= DUP_TRIGRAM_SIMILARITY)) {
				return { kind: "duplicate", existing: top, similarity: Math.max(Number(top.vsim), Number(top.sim)) };
			}
			similar = rows.filter((r) => Number(r.vsim) >= SIMILAR_VECTOR_SIMILARITY || Number(r.sim) >= 0.5);
		}

		if (core) {
			const entries = (await this.core(input.agent ?? "")).filter((m) => m.id !== input.replaces);
			const used = entries.reduce((n, m) => n + m.content.length, 0) + content.length;
			if (used > this.coreBudget) return { kind: "over_budget", used, budget: this.coreBudget, entries };
		}

		const client = await this.db.connect();
		try {
			await client.query("BEGIN");
			const { rows } = await client.query<{ id: string }>(
				`INSERT INTO memories (core, agent, topic, content, tags, source, embedding)
				 VALUES ($1, $2, $3, $4, $5, $6, $7::vector) RETURNING id`,
				[core, owner, input.topic?.trim() || null, content, tags, input.source ?? "agent", vector ? vectorLiteral(vector) : null],
			);
			if (input.replaces !== undefined) {
				await client.query("UPDATE memories SET archived_at = now() WHERE id = $1", [input.replaces]);
			}
			await client.query("COMMIT");
			if (core || input.replaces !== undefined) this.#coreVersion++;
			return { kind: "saved", id: Number(rows[0]!.id), ...(input.replaces !== undefined ? { replaced: input.replaces } : {}), embedded: vector !== undefined, similar };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async forget(id: number): Promise<boolean> {
		const { rows } = await this.db.query<{ core: boolean }>(
			"UPDATE memories SET archived_at = now() WHERE id = $1 AND archived_at IS NULL RETURNING core",
			[id],
		);
		if (rows[0]?.core) this.#coreVersion++;
		return rows.length > 0;
	}

	async get(ids: number[]): Promise<Memory[]> {
		const { rows } = await this.db.query<Memory>("SELECT * FROM memories WHERE id = ANY($1) AND archived_at IS NULL ORDER BY id", [ids]);
		return rows;
	}

	/**
	 * Query lexemes for full-text search, minus those in more than 25% of memories (the owner's name, "projeto"...):
	 * ts_rank has no IDF, so such words would outrank the rare words that matter. Keeps everything if all are common.
	 */
	async #informativeLexemes(query: string): Promise<string[]> {
		if (!this.#docFreq || Date.now() - this.#docFreq.at > 600_000) {
			const { rows } = await this.db.query<{ word: string; ndoc: number }>(
				"SELECT word, ndoc FROM ts_stat('SELECT tsv FROM memories WHERE archived_at IS NULL')",
			);
			const total = (await this.db.query<{ n: string }>("SELECT count(*) AS n FROM memories WHERE archived_at IS NULL")).rows[0]!.n;
			this.#docFreq = { at: Date.now(), total: Number(total), freq: new Map(rows.map((r) => [r.word, Number(r.ndoc)])) };
		}
		const { rows } = await this.db.query<{ l: string }>("SELECT unnest(tsvector_to_array(to_tsvector('pt_unaccent', $1))) AS l", [query]);
		const lexemes = rows.map((r) => r.l);
		const { total, freq } = this.#docFreq;
		const informative = total < 8 ? lexemes : lexemes.filter((l) => (freq.get(l) ?? 0) / total <= 0.25);
		return informative.length > 0 ? informative : lexemes;
	}

	/** Hybrid search: each signal ranks up to CANDIDATES rows; Reciprocal Rank Fusion merges them. */
	async recall(query: string, options: { limit?: number; tags?: string[]; includeCore?: boolean } = {}): Promise<Hit[]> {
		const limit = Math.min(Math.max(options.limit ?? 5, 1), 20);
		const [vector, lexemes] = await Promise.all([this.embedder.query(query), this.#informativeLexemes(query)]);
		const tags = (options.tags ?? []).map((t) => t.toLowerCase());
		const params: unknown[] = [query, tags, options.includeCore === true, lexemes];
		const filter = `archived_at IS NULL AND (cardinality($2::text[]) = 0 OR tags && $2::text[]) AND ($3::boolean OR NOT core)`;
		let vectorCte = "";
		if (vector) {
			params.push(vectorLiteral(vector), MAX_VECTOR_DISTANCE);
			vectorCte = `,
			vec AS (
				SELECT id, row_number() OVER (ORDER BY embedding <=> $5::vector) AS r
				  FROM memories
				 WHERE ${filter} AND embedding IS NOT NULL AND embedding <=> $5::vector < $6
				 ORDER BY embedding <=> $5::vector LIMIT ${CANDIDATES}
			)`;
		}
		const { rows } = await this.db.query<Hit>(
			`WITH q AS (
				-- OR between the informative lexemes: recall wants any overlap; ranking sorts out the rest.
				SELECT (SELECT string_agg(quote_literal(l), ' | ') FROM unnest($4::text[]) l)::tsquery AS tsq
			),
			fts AS (
				SELECT m.id, row_number() OVER (ORDER BY ts_rank_cd(m.tsv, q.tsq, 32) DESC) AS r
				  FROM memories m, q
				 WHERE ${filter} AND q.tsq IS NOT NULL AND m.tsv @@ q.tsq
				 ORDER BY ts_rank_cd(m.tsv, q.tsq, 32) DESC LIMIT ${CANDIDATES}
			),
			tri AS (
				SELECT id, row_number() OVER (ORDER BY word_similarity($1, content) DESC) AS r
				  FROM memories
				 WHERE ${filter} AND $1 <% content
				 ORDER BY word_similarity($1, content) DESC LIMIT ${CANDIDATES}
			)${vectorCte},
			fused AS (
				SELECT id, sum(1.0 / (${RRF_K} + r)) AS score, array_agg(via) AS via FROM (
					SELECT id, r, 'texto' AS via FROM fts
					UNION ALL SELECT id, r, 'trigrama' FROM tri
					${vector ? "UNION ALL SELECT id, r, 'vetor' FROM vec" : ""}
				) s GROUP BY id
			)
			SELECT m.id, m.core, m.agent, m.topic, m.content, m.tags, m.created_at, m.updated_at, f.score, f.via
			  FROM fused f JOIN memories m USING (id)
			 ORDER BY f.score DESC, m.updated_at DESC
			 LIMIT ${limit}`,
			params,
		);
		return rows.map((r) => ({ ...r, id: Number(r.id), score: Number(r.score) }));
	}

	/** Embed rows stored while the embedder was down (or after a model change). */
	async backfill(batch = 32): Promise<number> {
		let total = 0;
		for (;;) {
			const { rows } = await this.db.query<{ id: string; topic: string | null; content: string }>(
				"SELECT id, topic, content FROM memories WHERE embedding IS NULL AND archived_at IS NULL ORDER BY id LIMIT $1",
				[batch],
			);
			if (rows.length === 0) return total;
			const vectors = await this.embedder.documents(rows.map((r) => [r.topic, r.content].filter(Boolean).join("\n")));
			if (!vectors) return total;
			for (const [i, row] of rows.entries()) {
				await this.db.query("UPDATE memories SET embedding = $2::vector WHERE id = $1", [row.id, vectorLiteral(vectors[i]!)]);
			}
			total += rows.length;
		}
	}

	/** Drop every vector (and the column, when the size changes), then re-embed. */
	async reembed(): Promise<number> {
		await this.db.query("DROP INDEX IF EXISTS memories_embedding");
		await this.db.query(`ALTER TABLE memories ALTER COLUMN embedding TYPE vector(${this.embedder.dim}) USING NULL`);
		await this.db.query("CREATE INDEX memories_embedding ON memories USING hnsw (embedding vector_cosine_ops)");
		return this.backfill();
	}

	async stats(): Promise<{ total: number; core: number; withoutVector: number; archived: number }> {
		const { rows } = await this.db.query(
			`SELECT count(*) FILTER (WHERE archived_at IS NULL) AS total,
			        count(*) FILTER (WHERE archived_at IS NULL AND core) AS core,
			        count(*) FILTER (WHERE archived_at IS NULL AND embedding IS NULL) AS "withoutVector",
			        count(*) FILTER (WHERE archived_at IS NOT NULL) AS archived
			   FROM memories`,
		);
		const r = rows[0] as Record<string, string>;
		return { total: Number(r.total), core: Number(r.core), withoutVector: Number(r.withoutVector), archived: Number(r.archived) };
	}

	close(): Promise<void> {
		return this.db.end();
	}
}
