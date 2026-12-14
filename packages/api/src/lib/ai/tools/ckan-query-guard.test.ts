import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCkanQuery } from "./ckan-query-guard.js";

const DATASETS = ["stadsdelen", "groenvakken"];
const allows = (sql: string) => assert.doesNotReject(validateCkanQuery(sql, DATASETS), sql);
const rejects = (sql: string, message: RegExp) =>
	assert.rejects(validateCkanQuery(sql, DATASETS), message, sql);

test("laat de queries door die het model volgens de prompt schrijft", async () => {
	await allows("SELECT COUNT(*) FROM stadsdelen");
	await allows(
		"SELECT data->>'naam' as naam, (data->>'oppervlakte')::int as opp FROM stadsdelen WHERE data->>'status' = 'Actief' ORDER BY opp DESC LIMIT 10",
	);
	await allows("SELECT CONCAT('Prefix: ', data->>'veld') FROM stadsdelen ORDER BY RANDOM() LIMIT 100");
	await allows(
		"SELECT b.* FROM stadsdelen b, groenvakken g WHERE g.data->>'naam' = 'Zuiderpark' AND ST_Contains(g.geometry, b.geometry)",
	);
	await allows(
		"SELECT * FROM groenvakken WHERE ST_DWithin(geometry, ST_SetSRID(ST_MakePoint(4.3, 52.07), 4326), 0.01)",
	);
	await allows(
		"SELECT TRIM(data->>'naam'), EXTRACT(year FROM now()), CURRENT_DATE FROM stadsdelen s, LATERAL jsonb_array_elements(s.data->'polygon') p",
	);
	await allows("SELECT data->>'naam' FROM stadsdelen UNION SELECT data->>'naam' FROM groenvakken;");
});

test("een eigen CTE mag, ook recursief en in een subquery", async () => {
	await allows("WITH groot AS (SELECT * FROM stadsdelen) SELECT COUNT(*) FROM groot");
	await allows("WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT * FROM b");
	await allows("WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t");
	await allows("SELECT (WITH x AS (SELECT 1 AS n) SELECT n FROM x) FROM stadsdelen");
});

test("weigert de queries uit de Zerocopter-melding", async () => {
	await rejects(
		"SELECT current_setting('transaction_read_only') AS tx_read_only, current_user AS db_user, current_database() AS db, version() AS pg_version",
		/niet toegestaan/,
	);
	await rejects('SELECT migration_name FROM "_prisma_migrations" LIMIT 3', /niet beschikbaar/);
	await rejects('SELECT (SELECT COUNT(*) FROM "User") AS users', /Tabel User is niet beschikbaar/);
	await rejects("SELECT table_name FROM information_schema.tables", /niet beschikbaar/);
	await rejects("SELECT rolname FROM pg_roles WHERE rolname = current_user", /niet beschikbaar/);
	await rejects("SELECT rolpassword FROM pg_catalog.pg_authid", /niet beschikbaar/);
	await rejects(
		"SELECT has_table_privilege(current_user, 'User', chr(73)||chr(78)) FROM stadsdelen",
		/Functie has_table_privilege is niet toegestaan/,
	);
});

test("weigert tabellen buiten de datasets, ook met een schema ervoor of achter een CTE-naam", async () => {
	await rejects("SELECT * FROM public.stadsdelen", /niet beschikbaar/);
	await rejects('SELECT * FROM "CkanRecord"', /niet beschikbaar/);
	await rejects("SELECT * FROM buurten", /Tabel buurten is niet beschikbaar.*stadsdelen, groenvakken/);
	await rejects('TABLE "Session"', /niet beschikbaar/);
	// Zonder RECURSIVE wijst de naam binnen zijn eigen CTE naar de echte tabel.
	await rejects('WITH "User" AS (SELECT * FROM "User") SELECT * FROM "User"', /niet beschikbaar/);
	await rejects('WITH a AS (SELECT * FROM "User"), "User" AS (SELECT 1) SELECT * FROM a', /niet beschikbaar/);
	// Een CTE in een subquery geldt daarbuiten niet.
	await rejects(
		'SELECT * FROM "User" WHERE EXISTS (WITH "User" AS (SELECT 1) SELECT 1 FROM "User")',
		/niet beschikbaar/,
	);
	await rejects(
		'(WITH "User" AS (SELECT 1) SELECT * FROM "User") UNION ALL SELECT email FROM "User"',
		/niet beschikbaar/,
	);
});

test("weigert functies die buiten de datasets om lezen of de database belasten", async () => {
	await rejects(
		`SELECT query_to_xml('select * from "User"', true, false, '') FROM stadsdelen`,
		/Functie query_to_xml/,
	);
	await rejects("SELECT set_config('role', 'gdhadmin', true)", /Functie set_config/);
	await rejects("SELECT pg_catalog.pg_read_file('/etc/passwd')", /Functie pg_catalog.pg_read_file/);
	await rejects("SELECT pg_sleep(9) FROM stadsdelen", /Functie pg_sleep/);
	await rejects("SELECT * FROM generate_series(1, 100000000)", /Functie generate_series/);
	await rejects("SELECT * FROM dblink('host=x', 'select 1') AS t(a int)", /Functie dblink/);
	await rejects("SELECT public.st_x(geometry) FROM stadsdelen", /Functie public.st_x/);
	await rejects("SELECT session_user", /CURRENT_USER/);
});

test("weigert alles wat geen enkele SELECT is", async () => {
	await rejects("", /SQL syntax fout/);
	await rejects("SELECT 1; SELECT 2", /Alleen één SELECT/);
	await rejects('DELETE FROM "User"', /Alleen één SELECT/);
	await rejects("EXPLAIN SELECT 1", /Alleen één SELECT/);
	await rejects("SET ROLE gdhadmin", /Alleen één SELECT/);
	await rejects("WITH t AS (DELETE FROM stadsdelen RETURNING *) SELECT * FROM t", /Alleen SELECT queries/);
	await rejects("SELECT * INTO kopie FROM stadsdelen", /SELECT INTO/);
	await rejects("SELECT * FROM stadsdelen FOR UPDATE", /FOR UPDATE/);
	await rejects("SELECT FROM WHERE", /SQL syntax fout/);
});
