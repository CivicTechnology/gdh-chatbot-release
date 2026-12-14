import { Router } from "express";
import { optionalAuth } from "@/domains/auth/auth.middleware.js";
import { executeQuery } from "@/lib/ai/tools/query-ckan.js";
import { findStoredDataQuery, sendQueryError } from "./stored-data-query.js";

const router = Router();

/**
 * Extract column definitions from query results
 */
function extractColumns(
	rows: Record<string, unknown>[],
): Array<{ key: string; name: string }> {
	if (rows.length === 0) return [];

	const firstRow = rows[0];
	return Object.keys(firstRow).map((key) => ({
		key,
		name: key,
	}));
}

/**
 * POST /api/table/query
 * Re-executes the dataQuery stored with a showTable call to fetch table rows
 * This is used when loading a saved chat that has stripped row data
 */
router.post("/query", optionalAuth, async (req, res) => {
	try {
		const { datasets, sql, limit } = await findStoredDataQuery(req, "tool-showTable");

		// Execute the query
		const results = await executeQuery(datasets, sql);
		const totalRows = results.length;

		// Apply limit if specified
		const rows = limit
			? (results.slice(0, limit) as Record<string, unknown>[])
			: (results as Record<string, unknown>[]);

		const columns = extractColumns(rows);
		const truncated = limit != null && totalRows > limit;

		res.json({
			columns,
			rows,
			totalRows,
			truncated,
		});
	} catch (error) {
		sendQueryError(res, "table/query", error);
	}
});

export default router;
