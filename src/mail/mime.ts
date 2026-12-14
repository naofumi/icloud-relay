import libmime from "libmime";
import { simpleParser, type Attachment, type ParsedMail } from "mailparser";
import type { AttachmentInfo } from "./types";

export type StructureNode = {
	type?: string | null;
	subtype?: string | null;
	disposition?: string | null;
	dispositionParameters?: Record<string, string> | null;
	parameters?: Record<string, string> | null;
	size?: number | null;
	childNodes?: StructureNode[] | null;
	part?: string;
	encoding?: string | null;
};

/** Text/plain or text/html body part located via BODYSTRUCTURE (never attachments). */
export type TextBodyPart = {
	/** IMAP part id for imapflow `download(uid, part)` (root single-part uses `"1"` → TEXT). */
	part: string;
	kind: "text" | "html";
	/** Encoded size from BODYSTRUCTURE when present. */
	size: number | null;
};

/** Decode RFC 2047 encoded-words; RFC 2231 extended values are usually pre-merged by parsers. */
export function decodeMimeFilename(value: string | null | undefined): string | null {
	if (value == null) return null;
	const trimmed = String(value).trim();
	if (!trimmed) return null;
	try {
		const decoded = libmime.decodeWords(trimmed);
		return decoded?.trim() ? decoded.trim() : trimmed;
	} catch {
		return trimmed;
	}
}

/**
 * Normalize imapflow (`text/plain`) and legacy (`type`+`subtype`) structure nodes.
 * Exported as both names used by mail_read / mail_get_attachment call sites.
 */
export function structureContentType(node: StructureNode | null | undefined): string | null {
	if (!node?.type) return null;
	const raw = String(node.type).toLowerCase();
	if (raw.includes("/")) return raw;
	if (node.subtype) return `${raw}/${String(node.subtype).toLowerCase()}`;
	return raw || null;
}

export const structureMimeType = structureContentType;

function filenameFromNode(node: StructureNode): string | null {
	const raw =
		node.dispositionParameters?.filename ||
		node.dispositionParameters?.Filename ||
		node.dispositionParameters?.["filename*"] ||
		node.parameters?.name ||
		node.parameters?.Name ||
		node.parameters?.["name*"] ||
		null;
	return decodeMimeFilename(raw);
}

export function structureHasRealAttachment(node: StructureNode | null | undefined): boolean {
	if (!node) return false;
	if (isFetchableAttachmentPart(node)) return true;
	if (node.childNodes?.length) {
		return node.childNodes.some((child) => structureHasRealAttachment(child));
	}
	return false;
}

/** True when this single bodystructure node is an attachment or inline file (not a plain body part). */
export function isFetchableAttachmentPart(node: StructureNode | null | undefined): boolean {
	if (!node) return false;
	const disposition = (node.disposition ?? "").toLowerCase();
	const filename = filenameFromNode(node);
	if (disposition === "attachment") return true;
	if (filename) return true;
	if (disposition === "inline") {
		const type = structureContentType(node);
		if (type && !type.startsWith("text/") && !type.startsWith("multipart/")) return true;
	}
	return false;
}

export function attachmentsFromStructure(node: StructureNode | null | undefined): AttachmentInfo[] {
	const out: AttachmentInfo[] = [];
	const walk = (part: StructureNode | null | undefined) => {
		if (!part) return;
		if (isFetchableAttachmentPart(part)) {
			out.push({
				part: part.part ?? null,
				filename: filenameFromNode(part),
				contentType: structureContentType(part),
				size: typeof part.size === "number" ? part.size : null,
			});
		}
		for (const child of part.childNodes ?? []) walk(child);
	};
	walk(node);
	return out;
}

/**
 * Walk BODYSTRUCTURE for downloadable text bodies.
 * Skips attachment disposition / filename parts; descends multipart/* and message/rfc822.
 */
export function textBodyPartsFromStructure(
	node: StructureNode | null | undefined,
): TextBodyPart[] {
	const out: TextBodyPart[] = [];

	const walk = (part: StructureNode | null | undefined) => {
		if (!part) return;
		if (isFetchableAttachmentPart(part)) return;

		const mime = structureContentType(part);
		if (mime === "text/plain" || mime === "text/html") {
			out.push({
				part: part.part || "1",
				kind: mime === "text/html" ? "html" : "text",
				size: typeof part.size === "number" ? part.size : null,
			});
			return;
		}

		if (
			mime?.startsWith("multipart/") ||
			mime === "message/rfc822" ||
			(part.childNodes?.length ?? 0) > 0
		) {
			for (const child of part.childNodes ?? []) walk(child);
		}
	};

	walk(node);
	return out;
}

/** Combined encoded size of text parts when every part reports a size; otherwise null. */
export function textPartsEncodedSize(parts: TextBodyPart[]): number | null {
	let total = 0;
	for (const part of parts) {
		if (typeof part.size !== "number") return null;
		total += part.size;
	}
	return total;
}

export function findStructurePart(
	node: StructureNode | null | undefined,
	partId: string,
): StructureNode | null {
	if (!node) return null;
	const wanted = partId.trim();
	if (!wanted) return null;
	if (node.part === wanted) return node;
	for (const child of node.childNodes ?? []) {
		const hit = findStructurePart(child, wanted);
		if (hit) return hit;
	}
	// Single-part messages often omit part ids; IMAP "1" means the root leaf body.
	if (
		wanted === "1" &&
		!node.part &&
		!(node.childNodes && node.childNodes.length) &&
		!String(node.type ?? "").toLowerCase().startsWith("multipart/")
	) {
		return node;
	}
	return null;
}

/** Prefer structure rows (they carry IMAP part ids); fall back to parsed-only metadata. */
export function mergeAttachmentMetadata(
	structure: AttachmentInfo[],
	parsed: AttachmentInfo[],
): AttachmentInfo[] {
	if (structure.length) return structure;
	return parsed;
}

export function attachmentsFromParsed(parsed: ParsedMail): AttachmentInfo[] {
	return (parsed.attachments ?? []).map((att: Attachment) => ({
		part: null,
		filename: decodeMimeFilename(att.filename ?? null),
		contentType: att.contentType ?? null,
		size: typeof att.size === "number" ? att.size : att.content?.length ?? null,
	}));
}

export async function parseRawMessage(raw: Buffer | string): Promise<ParsedMail> {
	return simpleParser(raw);
}

export function headerLine(
	parsed: ParsedMail,
	name: string,
): string | null {
	const value = parsed.headers.get(name.toLowerCase());
	if (value == null) return null;
	if (Array.isArray(value)) return value.map(String).join(", ");
	if (typeof value === "object" && value && "text" in value) {
		return String((value as { text?: string }).text ?? value);
	}
	return String(value);
}

export function snippetFromText(text: string | null | undefined, maxChars: number): string | null {
	if (!text) return null;
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat) return null;
	if (flat.length <= maxChars) return flat;
	return `${flat.slice(0, maxChars)}…`;
}
