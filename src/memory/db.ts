import pg from "pg";

export type Db = pg.Pool;

export function openDb(url: string): Db {
	const pool = new pg.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
	// An idle client losing its connection must not crash the daemon; the next query reconnects.
	pool.on("error", (error) => console.warn(`[memory] postgres: ${error.message}`));
	return pool;
}

/** Ordered, idempotent migrations. `dim` is the embedding size; changing it needs a re-embed (see store.reembed). */
function migrations(dim: number): string[] {
	return [
		// 1: schema
		`
		CREATE EXTENSION IF NOT EXISTS vector;
		CREATE EXTENSION IF NOT EXISTS pg_trgm;
		CREATE EXTENSION IF NOT EXISTS unaccent;
		-- Every name here is schema-qualified: pg_dump/pg_restore run with search_path = '',
		-- so a bare 'pt_unaccent'::regconfig inside the function body breaks a plain restore.
		DO $$ BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'pt_unaccent' AND cfgnamespace = 'public'::regnamespace) THEN
				CREATE TEXT SEARCH CONFIGURATION public.pt_unaccent (COPY = portuguese);
				ALTER TEXT SEARCH CONFIGURATION public.pt_unaccent
					ALTER MAPPING FOR hword, hword_part, word WITH unaccent, portuguese_stem;
			END IF;
		END $$;
		-- Immutable wrapper: generated columns reject STABLE functions such as array_to_string.
		CREATE OR REPLACE FUNCTION public.memory_tsv(topic text, tags text[], content text) RETURNS tsvector
		LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
			SELECT setweight(to_tsvector('public.pt_unaccent'::regconfig, coalesce(topic, '')), 'A') ||
			       setweight(to_tsvector('public.pt_unaccent'::regconfig, coalesce(array_to_string(tags, ' '), '')), 'A') ||
			       setweight(to_tsvector('public.pt_unaccent'::regconfig, content), 'B')
		$f$;
		CREATE TABLE IF NOT EXISTS memories (
			id          bigserial PRIMARY KEY,
			core        boolean     NOT NULL DEFAULT false,
			agent       text,                -- author; for core: NULL = whole team, name = only that agent
			topic       text,
			content     text        NOT NULL,
			tags        text[]      NOT NULL DEFAULT '{}',
			source      text        NOT NULL DEFAULT 'agent',
			created_at  timestamptz NOT NULL DEFAULT now(),
			updated_at  timestamptz NOT NULL DEFAULT now(),
			archived_at timestamptz,
			embedding   vector(${dim}),
			tsv tsvector GENERATED ALWAYS AS (public.memory_tsv(topic, tags, content)) STORED
		);
		CREATE INDEX IF NOT EXISTS memories_tsv ON memories USING gin (tsv);
		CREATE INDEX IF NOT EXISTS memories_trgm ON memories USING gin (content gin_trgm_ops);
		CREATE INDEX IF NOT EXISTS memories_embedding ON memories USING hnsw (embedding vector_cosine_ops);
		CREATE INDEX IF NOT EXISTS memories_core ON memories (core, agent) WHERE archived_at IS NULL;
		`,
		// 2: restore-safe tsvector
		// Databases migrated with v1 carry the unqualified 'pt_unaccent' inside memory_tsv, and
		// pg_dump copies function bodies verbatim — so their dumps still failed to restore. The
		// generated column stores the call, not the config, so replacing the body is enough.
		`
		CREATE OR REPLACE FUNCTION public.memory_tsv(topic text, tags text[], content text) RETURNS tsvector
		LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
			SELECT setweight(to_tsvector('public.pt_unaccent'::regconfig, coalesce(topic, '')), 'A') ||
			       setweight(to_tsvector('public.pt_unaccent'::regconfig, coalesce(array_to_string(tags, ' '), '')), 'A') ||
			       setweight(to_tsvector('public.pt_unaccent'::regconfig, content), 'B')
		$f$;
		`,
	];
}

export async function migrate(db: Db, dim: number): Promise<void> {
	const client = await db.connect();
	try {
		// One migrator at a time (two daemons, or a CLI next to the daemon). The lock comes before
		// any DDL: concurrent CREATE TABLE IF NOT EXISTS schema_version races in the catalog, and
		// the loser dies on "duplicate key value violates unique constraint pg_type_typname_nsp_index".
		await client.query("SELECT pg_advisory_lock(hashtext('durable_ctl_migrate'))");
		await client.query("CREATE TABLE IF NOT EXISTS schema_version (version int PRIMARY KEY, applied_at timestamptz DEFAULT now())");
		const { rows } = await client.query<{ v: number | null }>("SELECT max(version) AS v FROM schema_version");
		const current = rows[0]?.v ?? 0;
		const all = migrations(dim);
		for (let version = current + 1; version <= all.length; version++) {
			await client.query("BEGIN");
			await client.query(all[version - 1]!);
			await client.query("INSERT INTO schema_version (version) VALUES ($1)", [version]);
			await client.query("COMMIT");
		}
		const { rows: dims } = await client.query<{ dim: number }>(
			"SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'memories'::regclass AND attname = 'embedding'",
		);
		if (dims[0] && dims[0].dim !== dim) {
			throw new Error(`memories.embedding tem ${dims[0].dim} dimensões, EMBED_DIM=${dim}. Rode: npm run memory -- reembed`);
		}
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		await client.query("SELECT pg_advisory_unlock(hashtext('durable_ctl_migrate'))").catch(() => {});
		client.release();
	}
}
