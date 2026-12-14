import type { Response } from "express";
import { z } from "zod";
import type { AuthenticatedRequest } from "@/domains/auth/auth.types.js";
import { getChatById } from "@/domains/chat/chat.service.js";
import { getMessageById } from "@/domains/message/message.service.js";
import { ChatSDKError } from "@/lib/errors.js";

const storedQueryRefSchema = z.object({
	messageId: z.string().uuid(),
	toolCallId: z.string().min(1),
	index: z.number().int().min(0).default(0),
});

const dataQuerySchema = z.object({
	datasets: z.array(z.string()).min(1),
	sql: z.string().min(1),
	limit: z.number().min(1).optional(),
});

type StoredToolPart = {
	type?: string;
	toolCallId?: string;
	output?: { dataQuery?: unknown; dataQueries?: unknown[] };
};

/**
 * Zoekt de dataQuery op die het model bij een opgeslagen tool-aanroep schreef.
 * SECURITY: de client stuurt alleen een verwijzing naar een bericht waar hij
 * bij mag. SQL uit een request wordt nooit uitgevoerd.
 */
export async function findStoredDataQuery(
	req: AuthenticatedRequest,
	toolType: "tool-showTable" | "tool-showMap",
): Promise<z.infer<typeof dataQuerySchema>> {
	const ref = storedQueryRefSchema.safeParse(req.body);
	if (!ref.success) throw new ChatSDKError("bad_request:api");

	const message = await getMessageById(ref.data.messageId);
	if (!message) throw new ChatSDKError("not_found:chat");
	await getChatById(message.chatId, {
		userId: req.user?.id,
		sessionId: req.anonymousSessionId,
	});

	const parts = Array.isArray(message.parts) ? (message.parts as StoredToolPart[]) : [];
	const output = parts.find(
		(part) => part?.type === toolType && part.toolCallId === ref.data.toolCallId,
	)?.output;
	const queries = output?.dataQueries ?? [output?.dataQuery];
	const query = dataQuerySchema.safeParse(queries[ref.data.index]);
	if (!query.success) throw new ChatSDKError("not_found:chat");

	return query.data;
}

/** Foutantwoord zonder databasemeldingen: die horen in de log, niet bij de client. */
export function sendQueryError(res: Response, label: string, error: unknown): void {
	if (error instanceof ChatSDKError) {
		res.status(error.statusCode).json(error.toResponse());
		return;
	}
	console.error(`[${label}] Error:`, error);
	res.status(500).json({ error: "Query execution failed" });
}
