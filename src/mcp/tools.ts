import type { MailCredentials } from "../mail/credentials";
import { assertEmailList, assertSingleLine } from "../mail/sanitize";
import type {
	DraftParams,
	FlagParams,
	GetAttachmentParams,
	ReadParams,
	ReplyParams,
	SearchParams,
	SendParams,
} from "../mail/types";
import { TOOLS, type ToolDefinition } from "./schemas";

export { TOOLS, type ToolDefinition };

/** Marker for tools that return binary MCP content blocks (resource / image). */
export const BINARY_TOOL_RESULT = "__binaryToolResult" as const;

export type BinaryToolResult = {
	[BINARY_TOOL_RESULT]: true;
	structured: {
		folder: string;
		uidValidity: number;
		uid: number;
		part: string;
		filename: string | null;
		contentType: string | null;
		size: number;
	};
	bytes: Buffer;
};

export function isBinaryToolResult(value: unknown): value is BinaryToolResult {
	return (
		Boolean(value) &&
		typeof value === "object" &&
		(value as { [BINARY_TOOL_RESULT]?: unknown })[BINARY_TOOL_RESULT] === true
	);
}

type MailSessionOptions = {
	credentials: MailCredentials;
	host?: string;
	port?: number;
	secure?: boolean;
	logger: false;
};

function sessionOptions(credentials: MailCredentials): MailSessionOptions {
	const host = process.env.IMAP_HOST?.trim();
	const portRaw = process.env.IMAP_PORT?.trim();
	const port = portRaw ? Number(portRaw) : undefined;
	const secure =
		process.env.IMAP_SECURE === "0" || process.env.IMAP_SECURE === "false"
			? false
			: process.env.IMAP_SECURE === "1" || process.env.IMAP_SECURE === "true"
				? true
				: undefined;
	return {
		credentials,
		...(host ? { host } : {}),
		...(port && Number.isFinite(port) ? { port } : {}),
		...(secure !== undefined ? { secure } : {}),
		logger: false,
	};
}

function asStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw new Error(`${field} must be an array of strings`);
	}
	return assertEmailList(
		value.map((entry) => entry.trim()).filter(Boolean),
		field,
	);
}

function asOptionalFlagList(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw new Error("flags must be an array of strings");
	}
	return value;
}

export async function callTool(
	name: string,
	args: Record<string, unknown>,
	credentials: MailCredentials,
): Promise<unknown> {
	const options = sessionOptions(credentials);

	switch (name) {
		case "mail_list_folders": {
			const { listFolders } = await import("../mail/imap");
			// Grok Bot structured results expect a single object, not a top-level array.
			return { folders: await listFolders(options) };
		}

		case "mail_search": {
			if (typeof args.folder !== "string" || !args.folder.trim()) {
				throw new Error("folder is required");
			}
			const params: SearchParams = {
				folder: args.folder.trim(),
				query: typeof args.query === "string" ? args.query : undefined,
				from: typeof args.from === "string" ? args.from : undefined,
				to: typeof args.to === "string" ? args.to : undefined,
				subject: typeof args.subject === "string" ? args.subject : undefined,
				since: typeof args.since === "string" ? args.since : undefined,
				before: typeof args.before === "string" ? args.before : undefined,
				unseen: typeof args.unseen === "boolean" ? args.unseen : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				cursor: typeof args.cursor === "string" ? args.cursor : undefined,
			};
			const { searchMessages } = await import("../mail/imap");
			return searchMessages(options, params);
		}

		case "mail_read": {
			const params: ReadParams = {
				folder: String(args.folder ?? ""),
				uidValidity: Number(args.uidValidity),
				uid: Number(args.uid),
				maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
			};
			if (!params.folder || !Number.isFinite(params.uidValidity) || !Number.isFinite(params.uid)) {
				throw new Error("folder, uidValidity, and uid are required");
			}
			const { readMessage } = await import("../mail/imap");
			return readMessage(options, params);
		}

		case "mail_get_attachment": {
			const params: GetAttachmentParams = {
				folder: String(args.folder ?? ""),
				uidValidity: Number(args.uidValidity),
				uid: Number(args.uid),
				part: String(args.part ?? ""),
			};
			if (
				!params.folder ||
				!Number.isFinite(params.uidValidity) ||
				!Number.isFinite(params.uid) ||
				!params.part.trim()
			) {
				throw new Error("folder, uidValidity, uid, and part are required");
			}
			const { getAttachment } = await import("../mail/imap");
			const attachment = await getAttachment(options, params);
			const result: BinaryToolResult = {
				[BINARY_TOOL_RESULT]: true,
				structured: {
					folder: attachment.folder,
					uidValidity: attachment.uidValidity,
					uid: attachment.uid,
					part: attachment.part,
					filename: attachment.filename,
					contentType: attachment.contentType,
					size: attachment.size,
				},
				bytes: attachment.bytes,
			};
			return result;
		}

		case "mail_set_seen": {
			const params: FlagParams = {
				folder: String(args.folder ?? ""),
				uidValidity: Number(args.uidValidity),
				uid: Number(args.uid),
				seen: Boolean(args.seen),
			};
			if (!params.folder || !Number.isFinite(params.uidValidity) || !Number.isFinite(params.uid)) {
				throw new Error("folder, uidValidity, uid, and seen are required");
			}
			if (typeof args.seen !== "boolean") {
				throw new Error("seen must be a boolean");
			}
			const { setSeenFlag } = await import("../mail/imap");
			return setSeenFlag(options, params);
		}

		case "mail_create_draft": {
			const params: DraftParams = {
				folder: typeof args.folder === "string" ? args.folder : undefined,
				to: asStringArray(args.to, "to"),
				cc: args.cc === undefined ? undefined : asStringArray(args.cc, "cc"),
				bcc: args.bcc === undefined ? undefined : asStringArray(args.bcc, "bcc"),
				subject: assertSingleLine(String(args.subject ?? ""), "subject"),
				text: typeof args.text === "string" ? args.text : undefined,
				html: typeof args.html === "string" ? args.html : undefined,
				flags: asOptionalFlagList(args.flags),
			};
			const { createDraft } = await import("../mail/imap");
			return createDraft(options, params);
		}

		case "mail_reply": {
			const folder = String(args.folder ?? "").trim();
			const uidValidity = Number(args.uidValidity);
			const uid = Number(args.uid);
			if (!folder || !Number.isFinite(uidValidity) || !Number.isFinite(uid)) {
				throw new Error("folder, uidValidity, and uid are required");
			}
			const mode = args.mode === "send" ? "send" : "draft";
			const replyParams: ReplyParams = {
				folder,
				uidValidity,
				uid,
				text: typeof args.text === "string" ? args.text : undefined,
				html: typeof args.html === "string" ? args.html : undefined,
				replyAll: typeof args.replyAll === "boolean" ? args.replyAll : undefined,
				to: args.to === undefined ? undefined : asStringArray(args.to, "to"),
				cc: args.cc === undefined ? undefined : asStringArray(args.cc, "cc"),
				bcc: args.bcc === undefined ? undefined : asStringArray(args.bcc, "bcc"),
				subject:
					args.subject === undefined
						? undefined
						: assertSingleLine(String(args.subject), "subject"),
				draftFolder: typeof args.draftFolder === "string" ? args.draftFolder : undefined,
				flags: asOptionalFlagList(args.flags),
				mode,
			};

			if (mode === "draft") {
				const { createReplyDraft } = await import("../mail/imap");
				const draft = await createReplyDraft(options, replyParams);
				return { mode: "draft", ...draft };
			}

			const { assertMailSendEnabled } = await import("../mail/access");
			assertMailSendEnabled();

			const { readMessage } = await import("../mail/imap");
			const { buildReplyMime } = await import("../mail/reply");
			const original = await readMessage(options, {
				folder: replyParams.folder,
				uidValidity: replyParams.uidValidity,
				uid: replyParams.uid,
			});
			const built = buildReplyMime(original, credentials.username, replyParams, {
				includeBccHeader: false,
			});
			const sendParams: SendParams = {
				to: built.to,
				cc: built.cc.length ? built.cc : undefined,
				bcc: built.bcc.length ? built.bcc : undefined,
				subject: built.subject,
				text: built.text,
				html: built.html,
				inReplyTo: built.inReplyTo,
				references: built.references,
			};

			const {
				issueSendToken,
				messageIdForSendNonce,
				verifySendTokenDetailed,
			} = await import("../mail/send-intent");

			if (args.confirm === true) {
				if (typeof args.sendToken !== "string") {
					throw new Error(
						"mail_reply send refused: missing sendToken. Call mail_reply with mode=send without confirm first, wait until confirmAfter, show the preview to a human for approval, then retry with confirm=true and that sendToken.",
					);
				}
				const check = verifySendTokenDetailed(credentials, sendParams, args.sendToken);
				if (!check.ok) {
					if (check.reason === "too_soon") {
						throw new Error(
							"mail_reply send refused: confirm is too soon after the preview. Wait until confirmAfter, show the preview to a human for approval, then retry.",
						);
					}
					throw new Error(
						"mail_reply send refused: missing, expired, or mismatched sendToken. Call mail_reply with mode=send without confirm to get a preview token.",
					);
				}
				const { sendOutboundMail } = await import("../mail/send");
				const result = await sendOutboundMail(
					{ credentials },
					{
						...sendParams,
						messageId: messageIdForSendNonce(credentials.username, check.nonce),
					},
				);
				return { mode: "send", ...result };
			}

			const { sendToken, expiresAt, confirmAfter } = issueSendToken(credentials, sendParams);
			return {
				mode: "send",
				needsConfirmation: true,
				message:
					"Do not send yet. A human must review and approve this reply preview. Wait until confirmAfter, then call mail_reply again with mode=send, confirm=true, and sendToken only after they explicitly approve. Automated confirm without human approval is not allowed.",
				preview: {
					to: sendParams.to,
					cc: sendParams.cc ?? [],
					bcc: sendParams.bcc ?? [],
					subject: sendParams.subject,
					inReplyTo: sendParams.inReplyTo,
					references: sendParams.references,
					textPreview: (sendParams.text ?? "").slice(0, 500),
				},
				sendToken,
				expiresAt,
				confirmAfter,
			};
		}

		case "mail_send": {
			const { assertMailSendEnabled } = await import("../mail/access");
			assertMailSendEnabled();
			const params: SendParams = {
				to: asStringArray(args.to, "to"),
				cc: args.cc === undefined ? undefined : asStringArray(args.cc, "cc"),
				bcc: args.bcc === undefined ? undefined : asStringArray(args.bcc, "bcc"),
				subject: assertSingleLine(String(args.subject ?? ""), "subject"),
				text: typeof args.text === "string" ? args.text : undefined,
				html: typeof args.html === "string" ? args.html : undefined,
			};

			const {
				issueSendToken,
				messageIdForSendNonce,
				verifySendTokenDetailed,
			} = await import("../mail/send-intent");

			if (args.confirm === true) {
				if (typeof args.sendToken !== "string") {
					throw new Error(
						"mail_send refused: missing sendToken. Call mail_send without confirm first, wait until confirmAfter, show the preview to a human for approval, then retry with confirm=true and that sendToken.",
					);
				}
				const check = verifySendTokenDetailed(credentials, params, args.sendToken);
				if (!check.ok) {
					if (check.reason === "too_soon") {
						throw new Error(
							"mail_send refused: confirm is too soon after the preview. Wait until confirmAfter, show the preview to a human for approval, then retry.",
						);
					}
					throw new Error(
						"mail_send refused: missing, expired, or mismatched sendToken. Call mail_send without confirm to get a preview token, show it to a human, then retry with confirm=true and that sendToken.",
					);
				}
				const { sendOutboundMail } = await import("../mail/send");
				return sendOutboundMail(
					{ credentials },
					{
						...params,
						messageId: messageIdForSendNonce(credentials.username, check.nonce),
					},
				);
			}

			const { sendToken, expiresAt, confirmAfter } = issueSendToken(credentials, params);
			const textPreview = (params.text ?? params.html ?? "").slice(0, 500);
			return {
				needsConfirmation: true,
				message:
					"Do not send yet. A human must review and approve this preview. Wait until confirmAfter, then call mail_send again with confirm=true and sendToken only after they explicitly approve. Automated confirm without human approval is not allowed.",
				preview: {
					to: params.to,
					cc: params.cc ?? [],
					bcc: params.bcc ?? [],
					subject: params.subject,
					textPreview,
				},
				sendToken,
				expiresAt,
				confirmAfter,
			};
		}

		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}
