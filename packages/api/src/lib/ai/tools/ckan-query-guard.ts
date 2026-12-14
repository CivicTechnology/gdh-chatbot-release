import { parse } from "libpg-query";

/**
 * Functies die een CKAN-query mag aanroepen. Wat hier niet staat wordt
 * geweigerd: functies als query_to_xml, dblink, set_config en pg_read_file
 * lezen buiten de datasets om, en repeat/lpad/generate_series kunnen de
 * database laten vollopen.
 */
const ALLOWED_FUNCTIONS = new Set([
	// Aggregaten en window-functies
	"count", "sum", "avg", "min", "max", "string_agg", "array_agg", "json_agg", "jsonb_agg",
	"json_object_agg", "jsonb_object_agg", "bool_and", "bool_or", "every", "stddev", "stddev_pop",
	"stddev_samp", "variance", "var_pop", "var_samp", "percentile_cont", "percentile_disc", "mode",
	"row_number", "rank", "dense_rank", "ntile", "lag", "lead", "first_value", "last_value",
	"nth_value", "percent_rank", "cume_dist",
	// Rekenen
	"abs", "round", "ceil", "ceiling", "floor", "trunc", "sqrt", "power", "exp", "ln", "log", "mod",
	"sign", "random", "pi", "degrees", "radians", "sin", "cos", "tan", "asin", "acos", "atan",
	"atan2", "width_bucket",
	// Tekst (TRIM, SUBSTRING, POSITION, OVERLAY en LIKE ... ESCAPE komen als pg_catalog.* binnen)
	"lower", "upper", "initcap", "length", "char_length", "character_length", "concat", "concat_ws",
	"btrim", "ltrim", "rtrim", "substring", "substr", "left", "right", "replace", "regexp_replace",
	"regexp_match", "regexp_matches", "regexp_split_to_array", "regexp_split_to_table",
	"split_part", "string_to_array", "array_to_string", "position", "strpos", "starts_with",
	"reverse", "translate", "overlay", "like_escape", "similar_to_escape", "to_char", "to_number",
	// Datum en tijd (EXTRACT en AT TIME ZONE komen als pg_catalog.* binnen)
	"now", "date_trunc", "date_part", "extract", "age", "to_date", "to_timestamp", "make_date",
	"timezone",
	// Arrays
	"array_length", "cardinality", "unnest", "array_position", "array_remove", "array_append",
	"array_cat",
	// JSON
	"jsonb_array_elements", "jsonb_array_elements_text", "jsonb_array_length", "jsonb_typeof",
	"jsonb_object_keys", "jsonb_each", "jsonb_each_text", "jsonb_extract_path",
	"jsonb_extract_path_text", "jsonb_build_object", "jsonb_build_array", "jsonb_path_exists",
	"jsonb_path_query", "jsonb_path_query_array", "jsonb_path_query_first", "jsonb_strip_nulls",
	"to_jsonb", "to_json", "json_build_object", "json_build_array", "json_array_elements",
	"json_array_elements_text", "json_array_length", "json_typeof", "json_object_keys",
	"json_extract_path_text", "row_to_json",
	// PostGIS
	"st_dwithin", "st_setsrid", "st_makepoint", "st_point", "st_centroid", "st_pointonsurface",
	"st_contains", "st_within", "st_intersects", "st_touches", "st_overlaps", "st_crosses",
	"st_covers", "st_coveredby", "st_equals", "st_disjoint", "st_distance", "st_distancesphere",
	"st_x", "st_y", "st_xmin", "st_xmax", "st_ymin", "st_ymax", "st_area", "st_length",
	"st_perimeter", "st_astext", "st_asgeojson", "st_geomfromtext", "st_geomfromgeojson",
	"st_transform", "st_buffer", "st_intersection", "st_union", "st_collect", "st_envelope",
	"st_makeenvelope", "st_extent", "st_convexhull", "st_boundary", "st_simplify", "st_srid",
	"st_isvalid", "st_makevalid", "st_isempty", "st_npoints", "st_numgeometries",
	"st_geometrytype", "st_closestpoint", "st_startpoint", "st_endpoint", "st_multi",
	"st_force2d", "st_azimuth",
]);

/** CURRENT_DATE, CURRENT_TIME(STAMP) en LOCALTIME(STAMP); niet CURRENT_USER en verwanten. */
const DATE_TIME_VALUE = /^SVFOP_(CURRENT_(DATE|TIME)|LOCALTIME)/;

type AstNode = Record<string, unknown>;
type NameNode = { String?: { sval?: string } };
type CteNode = { CommonTableExpr: { ctename: string; ctequery: unknown } };

function isAstNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkRelation(relation: AstNode, visible: ReadonlySet<string>): void {
	const name = String(relation.relname);
	if (relation.schemaname || relation.catalogname || !visible.has(name)) {
		throw new Error(
			`Tabel ${name} is niet beschikbaar. Een query mag alleen de datasets uit 'datasets' gebruiken: ${[...visible].join(", ")}`,
		);
	}
}

function checkFunction(call: AstNode): void {
	const parts = (call.funcname as NameNode[]).map((part) => part.String?.sval);
	const isPgCatalog = parts.length === 2 && parts[0] === "pg_catalog";
	const name = parts.length === 1 || isPgCatalog ? parts.at(-1) : undefined;
	if (!name || !ALLOWED_FUNCTIONS.has(name)) {
		throw new Error(`Functie ${parts.join(".")} is niet toegestaan in een dataset-query`);
	}
}

function checkSelect(select: AstNode, outer: ReadonlySet<string>): void {
	if (select.intoClause || select.lockingClause) {
		throw new Error("SELECT INTO en FOR UPDATE zijn niet toegestaan");
	}

	const visible = new Set(outer);
	const withClause = select.withClause as { ctes?: CteNode[]; recursive?: boolean } | undefined;
	const ctes = (withClause?.ctes ?? []).map((cte) => cte.CommonTableExpr);
	if (withClause?.recursive) {
		for (const cte of ctes) visible.add(cte.ctename);
	}
	for (const cte of ctes) {
		// Zonder RECURSIVE ziet een CTE zichzelf en de CTE's na hem niet. Zo'n naam
		// wijst dan naar een echte tabel, dus hij telt pas mee na zijn eigen query.
		checkNode(cte.ctequery, visible);
		visible.add(cte.ctename);
	}

	for (const [key, value] of Object.entries(select)) {
		if (key === "withClause") continue;
		// De armen van UNION/INTERSECT/EXCEPT zijn zelf een SelectStmt, zonder wrapper.
		if (key === "larg" || key === "rarg") checkSelect(value as AstNode, visible);
		else checkNode(value, visible);
	}
}

function checkNode(node: unknown, visible: ReadonlySet<string>): void {
	if (Array.isArray(node)) {
		for (const item of node) checkNode(item, visible);
		return;
	}
	if (!isAstNode(node)) return;

	// Op eigenschap in plaats van op nodetype: zo valt een tabel- of functienaam
	// ook op als de parser hem zonder wrapper in een getypeerd veld zet.
	if ("relname" in node) checkRelation(node, visible);
	if ("funcname" in node) checkFunction(node);

	for (const [key, value] of Object.entries(node)) {
		if (key === "SelectStmt") {
			checkSelect(value as AstNode, visible);
			continue;
		}
		if (key.endsWith("Stmt")) {
			throw new Error("Alleen SELECT queries zijn toegestaan");
		}
		if (key === "SQLValueFunction" && !DATE_TIME_VALUE.test(String((value as AstNode).op))) {
			throw new Error("CURRENT_USER en verwante waarden zijn niet toegestaan");
		}
		checkNode(value, visible);
	}
}

/**
 * Laat een query alleen door als het één SELECT is die niets anders leest dan
 * de opgegeven datasets (en zijn eigen CTE's) en alleen functies uit
 * ALLOWED_FUNCTIONS aanroept. Controleert op de parse tree van PostgreSQL zelf,
 * niet op tekst: een blocklist van keywords houdt `SELECT * FROM "User"` niet tegen.
 */
export async function validateCkanQuery(sql: string, datasets: string[]): Promise<void> {
	let statements: { stmt?: AstNode }[];
	try {
		statements = (await parse(sql)).stmts ?? [];
	} catch (error) {
		throw new Error(`SQL syntax fout: ${error instanceof Error ? error.message : String(error)}`);
	}

	const [first] = statements;
	if (statements.length !== 1 || !first?.stmt?.SelectStmt) {
		throw new Error("Alleen één SELECT query is toegestaan");
	}
	checkNode(first.stmt, new Set(datasets));
}
