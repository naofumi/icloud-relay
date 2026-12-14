import { describe, expect, it } from "vitest";
import {
	attachmentsFromStructure,
	snippetFromText,
	structureHasRealAttachment,
	textBodyPartsFromStructure,
	textPartsEncodedSize,
} from "../src/mail/mime";

describe("attachment heuristics", () => {
	it("does not treat multipart/alternative as attachments", () => {
		const structure = {
			type: "multipart",
			subtype: "alternative",
			childNodes: [
				{ type: "text", subtype: "plain", size: 32 },
				{ type: "text", subtype: "html", size: 40 },
			],
		};
		expect(structureHasRealAttachment(structure)).toBe(false);
		expect(attachmentsFromStructure(structure)).toEqual([]);
	});

	it("detects filename / attachment disposition", () => {
		const structure = {
			type: "multipart",
			subtype: "mixed",
			childNodes: [
				{ type: "text", subtype: "plain", size: 20 },
				{
					type: "application",
					subtype: "pdf",
					disposition: "attachment",
					dispositionParameters: { filename: "report.pdf" },
					parameters: { name: "report.pdf" },
					size: 12,
				},
			],
		};
		expect(structureHasRealAttachment(structure)).toBe(true);
		expect(attachmentsFromStructure(structure)).toEqual([
			{
				part: null,
				filename: "report.pdf",
				contentType: "application/pdf",
				size: 12,
			},
		]);
	});

	it("includes IMAP part ids when present on structure nodes", () => {
		const structure = {
			type: "multipart",
			subtype: "mixed",
			childNodes: [
				{ part: "1", type: "text", subtype: "plain", size: 20 },
				{
					part: "2",
					type: "application/pdf",
					disposition: "attachment",
					dispositionParameters: { filename: "report.pdf" },
					size: 12,
				},
			],
		};
		expect(attachmentsFromStructure(structure)).toEqual([
			{
				part: "2",
				filename: "report.pdf",
				contentType: "application/pdf",
				size: 12,
			},
		]);
	});

	it("builds bounded snippets from decoded text", () => {
		expect(snippetFromText("  hello\n\nworld  ", 20)).toBe("hello world");
		expect(snippetFromText("abcdefghij", 5)).toBe("abcde…");
		expect(snippetFromText("   ", 10)).toBeNull();
	});
});

describe("textBodyPartsFromStructure", () => {
	it("collects plain+html under multipart/mixed and skips attachments", () => {
		const structure = {
			type: "multipart/mixed",
			childNodes: [
				{
					type: "multipart/alternative",
					childNodes: [
						{ part: "1.1", type: "text/plain", size: 10 },
						{ part: "1.2", type: "text/html", size: 20 },
					],
				},
				{
					part: "2",
					type: "application/pdf",
					disposition: "attachment",
					dispositionParameters: { filename: "big.pdf" },
					size: 3_000_000,
				},
			],
		};
		expect(textBodyPartsFromStructure(structure)).toEqual([
			{ part: "1.1", kind: "text", size: 10 },
			{ part: "1.2", kind: "html", size: 20 },
		]);
		expect(textPartsEncodedSize(textBodyPartsFromStructure(structure))).toBe(30);
	});

	it("descends message/rfc822 and skips filename parts", () => {
		const structure = {
			type: "multipart/mixed",
			childNodes: [
				{
					part: "1",
					type: "message/rfc822",
					childNodes: [
						{
							part: "1.1",
							type: "text/plain",
							size: 8,
						},
					],
				},
				{
					part: "2",
					type: "text/plain",
					disposition: "attachment",
					dispositionParameters: { filename: "note.txt" },
					size: 99,
				},
			],
		};
		expect(textBodyPartsFromStructure(structure)).toEqual([
			{ part: "1.1", kind: "text", size: 8 },
		]);
	});

	it("uses part 1 for a root single-part text body", () => {
		expect(
			textBodyPartsFromStructure({
				type: "text/plain",
				parameters: { charset: "utf-8" },
				size: 12,
			}),
		).toEqual([{ part: "1", kind: "text", size: 12 }]);
	});
});
