import { describe, expect, it } from "vitest";
import {
	attachmentsFromStructure,
	snippetFromText,
	structureHasRealAttachment,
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
