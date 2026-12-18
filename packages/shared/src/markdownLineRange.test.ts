import { describe, expect, it } from "vite-plus/test";

import {
  resolveMarkdownFootnotesLineRange,
  resolveMarkdownSourceLineRange,
} from "./markdownLineRange.ts";

describe("resolveMarkdownSourceLineRange", () => {
  it("returns null for empty or whitespace-only selections", () => {
    expect(
      resolveMarkdownSourceLineRange("# Hello\n\nWorld", { selectedText: "   \n\t " }),
    ).toBeNull();
  });

  it("maps headings, wrapped paragraphs, and inline formatting to 1-based source lines", () => {
    const markdown = [
      "# Architecture Overview",
      "",
      "We use **Effect** and [TanStack Router](https://tanstack.com/router)",
      "with `Schema` validation across surfaces.",
      "",
      "## Next Steps",
    ].join("\n");

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Architecture Overview",
      }),
    ).toEqual({ startLine: 1, endLine: 1 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Effect and TanStack Router with Schema",
        prefix: "We use ",
        suffix: " validation across surfaces.",
      }),
    ).toEqual({ startLine: 3, endLine: 4 });
  });

  it("preserves line numbers when leading YAML frontmatter is masked", () => {
    const markdown = [
      "---",
      "title: Overview",
      "author: Alice",
      "---",
      "",
      "# Overview",
      "",
      "Body text starts here.",
    ].join("\n");

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Overview",
        prefix: "",
        suffix: " Body text starts here.",
      }),
    ).toEqual({ startLine: 6, endLine: 6 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Body text starts here.",
      }),
    ).toEqual({ startLine: 8, endLine: 8 });
  });

  it("disambiguates repeated identical passages using prefix, suffix, and relative offset", () => {
    const markdown = [
      "First section.",
      "",
      "- Reset state",
      "- Validate input",
      "",
      "Middle section.",
      "",
      "- Validate input",
      "- Reset state",
    ].join("\n");

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Reset state",
        prefix: "First section. ",
        suffix: " Validate input",
        relativeOffset: 0.2,
      }),
    ).toEqual({ startLine: 3, endLine: 3 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Reset state",
        prefix: "Middle section. Validate input ",
        suffix: "",
        relativeOffset: 0.9,
      }),
    ).toEqual({ startLine: 9, endLine: 9 });
  });

  it("maps fenced code blocks, task lists, alerts, tables, and math to exact lines", () => {
    const markdown = [
      "- [x] Ship parser",
      "",
      "> [!WARNING]",
      "> Watch out for stale caches.",
      "",
      "```ts",
      "const first = 1;",
      "const second = 2;",
      "```",
      "",
      "| Name | Role |",
      "| --- | --- |",
      "| Alice | Admin |",
      "",
      "Inline math $x^2 + 1$ here.",
    ].join("\n");

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Ship parser",
      }),
    ).toEqual({ startLine: 1, endLine: 1 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Watch out for stale caches.",
      }),
    ).toEqual({ startLine: 4, endLine: 4 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "const second = 2;",
      }),
    ).toEqual({ startLine: 8, endLine: 8 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Alice",
        prefix: "Name Role ",
      }),
    ).toEqual({ startLine: 13, endLine: 13 });

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "x^2 + 1",
        prefix: "Inline math ",
        suffix: " here.",
      }),
    ).toEqual({ startLine: 15, endLine: 15 });
  });

  it("falls back gracefully when rendered chip labels differ slightly from raw Markdown", () => {
    const markdown = [
      "# References",
      "",
      "Inspect `src/components/files/FileSelectionToolbar.tsx:42` before editing.",
    ].join("\n");

    expect(
      resolveMarkdownSourceLineRange(markdown, {
        selectedText: "Inspect FileSelectionToolbar.tsx:42 before editing.",
      }),
    ).toEqual({ startLine: 3, endLine: 3 });
  });
});

describe("resolveMarkdownFootnotesLineRange", () => {
  it("maps selections in a split footnotes section back to full file lines", () => {
    const firstDef = "[^alpha]: First footnote explanation.";
    const secondDef = "[^beta]: Second footnote\n    spanning two lines.";
    const body = "See[^alpha] and[^beta].\n\n";
    const fileStart1 = body.length;
    const gap = "\n\n";
    const fileStart2 = fileStart1 + firstDef.length + gap.length;
    const contents = `${body}${firstDef}${gap}${secondDef}`;
    const definitionsText = `${firstDef}${gap}${secondDef}`;
    const definitionSpans: ReadonlyArray<readonly [number, number]> = [
      [fileStart1, firstDef.length],
      [fileStart2, secondDef.length],
    ];

    expect(
      resolveMarkdownFootnotesLineRange(contents, definitionsText, definitionSpans, {
        selectedText: "spanning two lines.",
      }),
    ).toEqual({ startLine: 6, endLine: 6 });
  });
});
