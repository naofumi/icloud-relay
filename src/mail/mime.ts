import { simpleParser, type Attachment, type ParsedMail } from "mailparser";
import type { AttachmentInfo } from "./types";

type StructureNode = {
	type?: string | null;
	subtype?: string | null;
	disposition?: string | null;
	dispositionParameters?: Record<string, string> | null;
	parameters?: Record<string, string> | null;
	size?: number | null;
	childNodes?: StructureNode[] | null;
	part?: string;
};

export function structureHasRealAttachment(node: StructureNode | null | undefined): boolean {
	if (!node) return false;
	const disposition = (node.disposition ?? "").toLowerCase();
	const filename =
		node.dispositionParameters?.filename ||
		node.dispositionParameters?.Filename ||
		node.parameters?.name ||
		node.parameters?.Name ||
		null;
	if (filename) return true;
	if (disposition === "attachment") return true;
	if (node.childNodes?.length) {
		return node.childNodes.some((child) => structureHasRealAttachment(child));
	}
	return false;
}

export function attachmentsFromStructure(node: StructureNode | null | undefined): AttachmentInfo[] {
	const out: AttachmentInfo[] = [];
	const walk = (part: StructureNode | null | undefined) => {
		if (!part) return;
		const disposition = (part.disposition ?? "").toLowerCase();
		const filename =
			part.dispositionParameters?.filename ||
			part.dispositionParameters?.Filename ||
			part.parameters?.name ||
			part.parameters?.Name ||
			null;
		const isAttach = Boolean(filename) || disposition === "attachment";
		if (isAttach) {
			const type = part.type && part.subtype ? `${part.type}/${part.subtype}` : null;
			out.push({
				filename: filename ?? null,
				contentType: type,
				size: typeof part.size === "number" ? part.size : null,
			});
		}
		for (const child of part.childNodes ?? []) walk(child);
	};
	walk(node);
	return out;
}

export function attachmentsFromParsed(parsed: ParsedMail): AttachmentInfo[] {
	return (parsed.attachments ?? []).map((att: Attachment) => ({
		filename: att.filename ?? null,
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
