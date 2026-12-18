import type { Nodes, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";
import { remarkGithubAlerts } from "./markdownGithubAlerts.ts";

export interface MarkdownSelectionTextQuery {
  /** Text rendered inside the DOM selection. */
  readonly selectedText: string;
  /** Rendered text immediately before the selection within the same scope/chunk. */
  readonly prefix?: string | undefined;
  /** Rendered text immediately after the selection within the same scope/chunk. */
  readonly suffix?: string | undefined;
  /** Approximate 0..1 progress of the selection through the chunk's rendered text. */
  readonly relativeOffset?: number | undefined;
}

export interface MarkdownLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

interface IndexedWord {
  readonly key: string;
  readonly raw: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly charStart: number;
  readonly charEnd: number;
}

interface MarkdownSourceIndex {
  readonly text: string;
  readonly lowerText: string;
  readonly charLines: ReadonlyArray<number>;
  readonly words: ReadonlyArray<IndexedWord>;
  readonly strippedLines: ReadonlyArray<string>;
  readonly lineCount: number;
  readonly firstBodyLine: number;
}

const FENCE_OPEN = /^ {0,3}(?:`{3,}|~{3,})/;
const WORD_TOKEN = /[\p{L}\p{N}]+/gu;
const CONTEXT_LIMIT = 160;
const INDEX_CACHE_LIMIT = 16;

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })
  .use(remarkGithubAlerts)
  .freeze();

const indexCache = new Map<string, MarkdownSourceIndex>();

const BLOCK_CONTAINER_TYPES = new Set([
  "blockquote",
  "code",
  "footnoteDefinition",
  "heading",
  "list",
  "listItem",
  "math",
  "paragraph",
  "table",
  "tableCell",
  "tableRow",
  "thematicBreak",
]);

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function countLineBreaks(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value.charCodeAt(index);
    if (ch === 10) count += 1;
    else if (ch === 13) {
      count += 1;
      if (value.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return count;
}

function stripMarkdownLineSyntax(line: string): string {
  if (FENCE_OPEN.test(line)) return "";
  if (/^ {0,3}\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*:?-+:?[ \t]*\|?[ \t]*$/.test(line)) return "";
  if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)) return "";
  return normalizeWhitespace(
    line
      .replace(/^(?: {0,3}>\s*)+/, "")
      .replace(/^ {0,3}#{1,6}[ \t]+/, "")
      .replace(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\\([!-/:-@[-`{-~])/g, "$1")
      .replace(/(\*\*|__|~~|`)/g, "")
      .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$|[.,!?;:])/g, "$1")
      .replace(/\|/g, " "),
  );
}

function buildWords(text: string, charLines: ReadonlyArray<number>): IndexedWord[] {
  const words: IndexedWord[] = [];
  for (const match of text.matchAll(WORD_TOKEN)) {
    const charStart = match.index;
    const charEnd = charStart + match[0].length;
    const startLine = charLines[charStart] ?? 1;
    const endLine = charLines[charEnd - 1] ?? startLine;
    words.push({
      key: match[0].toLowerCase(),
      raw: match[0],
      startLine,
      endLine,
      charStart,
      charEnd,
    });
  }
  return words;
}

function extractHtmlTextSegments(
  html: string,
  startLine: number,
): Array<{ readonly text: string; readonly line: number }> {
  const segments: Array<{ text: string; line: number }> = [];
  let line = startLine;
  let index = 0;
  let current = "";
  let segmentLine = line;

  const flush = () => {
    if (current.length > 0) {
      segments.push({ text: current, line: segmentLine });
      current = "";
    }
  };

  while (index < html.length) {
    if (html.startsWith("<!--", index)) {
      flush();
      const close = html.indexOf("-->", index + 4);
      const end = close === -1 ? html.length : close + 3;
      line += countLineBreaks(html.slice(index, end));
      index = end;
      continue;
    }
    if (html[index] === "<") {
      const close = html.indexOf(">", index + 1);
      if (close !== -1) {
        flush();
        line += countLineBreaks(html.slice(index, close + 1));
        segments.push({ text: " ", line });
        index = close + 1;
        continue;
      }
    }
    const ch = html[index]!;
    if (ch === "\r" || ch === "\n") {
      flush();
      if (ch === "\r" && html[index + 1] === "\n") index += 1;
      line += 1;
      segments.push({ text: " ", line });
      index += 1;
      continue;
    }
    if (current.length === 0) segmentLine = line;
    current += ch;
    index += 1;
  }
  flush();
  return segments;
}

function buildMarkdownSourceIndex(markdown: string): MarkdownSourceIndex {
  const cached = indexCache.get(markdown);
  if (cached) return cached;

  const masked = maskMarkdownFrontmatter(markdown);
  const sourceLines = masked.split(/\r\n|\r|\n/);
  const lineCount = sourceLines.length;
  const firstBodyLine = Math.max(
    1,
    sourceLines.findIndex((line) => line.trim().length > 0) + 1 || 1,
  );
  const tree = parser.runSync(parser.parse(masked)) as Root;

  const chars: string[] = [];
  const charLines: number[] = [];
  let lastLine = firstBodyLine;

  const pushSeparator = (line: number) => {
    if (chars.length === 0 || chars.at(-1) === " ") return;
    chars.push(" ");
    charLines.push(line);
  };

  const pushText = (value: string, startLine: number, maxLine: number) => {
    let line = Math.max(1, Math.min(lineCount, startLine));
    for (let index = 0; index < value.length; index += 1) {
      const ch = value[index]!;
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && value[index + 1] === "\n") index += 1;
        pushSeparator(line);
        line = Math.min(maxLine, line + 1);
        continue;
      }
      if (/\s/.test(ch)) {
        pushSeparator(line);
      } else {
        chars.push(ch);
        charLines.push(line);
        lastLine = line;
      }
    }
  };

  const visit = (node: Nodes | RootContent) => {
    const startLine = node.position?.start.line ?? lastLine;
    const endLine = node.position?.end.line ?? startLine;

    switch (node.type) {
      case "text":
      case "inlineCode":
        pushText(node.value, startLine, endLine);
        return;
      case "code": {
        pushSeparator(startLine);
        const openingLine = sourceLines[startLine - 1] ?? "";
        const contentStart = FENCE_OPEN.test(openingLine) ? startLine + 1 : startLine;
        pushText(node.value, contentStart, endLine);
        pushSeparator(endLine);
        return;
      }
      case "inlineMath":
        pushText(node.value, startLine, endLine);
        return;
      case "math": {
        pushSeparator(startLine);
        const openingLine = sourceLines[startLine - 1] ?? "";
        const contentStart = /^ {0,3}\$\$[ \t]*$/.test(openingLine) ? startLine + 1 : startLine;
        pushText(node.value, contentStart, endLine);
        pushSeparator(endLine);
        return;
      }
      case "html": {
        for (const segment of extractHtmlTextSegments(node.value, startLine)) {
          pushText(segment.text, segment.line, endLine);
        }
        return;
      }
      case "break":
        pushSeparator(startLine);
        return;
      case "footnoteReference":
      case "image":
      case "imageReference":
      case "definition":
        return;
      default:
        break;
    }

    const isBlock = BLOCK_CONTAINER_TYPES.has(node.type);
    if (isBlock) pushSeparator(startLine);
    if ("children" in node) {
      for (const child of node.children) {
        visit(child);
      }
    }
    if (isBlock) pushSeparator(endLine);
  };

  visit(tree);
  while (chars.at(-1) === " ") {
    chars.pop();
    charLines.pop();
  }

  const text = chars.join("");
  const index: MarkdownSourceIndex = {
    text,
    lowerText: text.toLowerCase(),
    charLines,
    words: buildWords(text, charLines),
    strippedLines: sourceLines.map(stripMarkdownLineSyntax),
    lineCount,
    firstBodyLine,
  };

  if (indexCache.size >= INDEX_CACHE_LIMIT) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  indexCache.set(markdown, index);
  return index;
}

function commonSuffixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit && a[a.length - 1 - count] === b[b.length - 1 - count]) {
    count += 1;
  }
  return count;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit && a[count] === b[count]) {
    count += 1;
  }
  return count;
}

function clampRange(startLine: number, endLine: number, lineCount: number): MarkdownLineRange {
  const start = Math.max(1, Math.min(lineCount, Math.min(startLine, endLine)));
  const end = Math.max(start, Math.min(lineCount, Math.max(startLine, endLine)));
  return { startLine: start, endLine: end };
}

function matchSubstringOccurrences(
  haystack: string,
  needle: string,
  charLines: ReadonlyArray<number>,
  lineCount: number,
  prefix: string,
  suffix: string,
  relativeOffset: number,
): MarkdownLineRange | null {
  if (!needle) return null;
  const occurrences: number[] = [];
  for (let pos = haystack.indexOf(needle); pos !== -1; pos = haystack.indexOf(needle, pos + 1)) {
    occurrences.push(pos);
  }
  if (occurrences.length === 0) return null;

  let bestPos = occurrences[0]!;
  if (occurrences.length > 1) {
    const normPrefix = prefix.slice(-CONTEXT_LIMIT).trimEnd();
    const normSuffix = suffix.slice(0, CONTEXT_LIMIT).trimStart();
    let bestContextScore = -1;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const pos of occurrences) {
      const before = haystack.slice(Math.max(0, pos - CONTEXT_LIMIT), pos).trimEnd();
      const after = haystack
        .slice(pos + needle.length, pos + needle.length + CONTEXT_LIMIT)
        .trimStart();
      const score =
        (normPrefix ? commonSuffixLength(before, normPrefix) : 0) +
        (normSuffix ? commonPrefixLength(after, normSuffix) : 0);
      const ratio = haystack.length > 0 ? pos / haystack.length : 0;
      const distance = Math.abs(ratio - relativeOffset);
      if (score > bestContextScore || (score === bestContextScore && distance < bestDistance)) {
        bestContextScore = score;
        bestDistance = distance;
        bestPos = pos;
      }
    }
  }

  const startLine = charLines[bestPos] ?? 1;
  const endLine = charLines[bestPos + needle.length - 1] ?? startLine;
  return clampRange(startLine, endLine, lineCount);
}

function queryWords(value: string): string[] {
  return Array.from(value.matchAll(WORD_TOKEN), (match) => match[0].toLowerCase());
}

function wordMatches(candidate: IndexedWord, target: string): boolean {
  return candidate.key === target || candidate.key.includes(target);
}

function matchWordSequence(
  index: MarkdownSourceIndex,
  selected: string,
  prefix: string,
  suffix: string,
  relativeOffset: number,
): MarkdownLineRange | null {
  const targetWords = queryWords(selected);
  if (targetWords.length === 0 || index.words.length === 0) return null;

  const prefixWords = queryWords(prefix).slice(-6);
  const suffixWords = queryWords(suffix).slice(0, 6);
  const firstTarget = targetWords[0]!;
  const lastTarget = targetWords.at(-1)!;
  const maxSpan = Math.max(targetWords.length * 4 + 8, 24);

  let best: {
    readonly score: number;
    readonly distance: number;
    readonly startLine: number;
    readonly endLine: number;
  } | null = null;

  for (let startIdx = 0; startIdx < index.words.length; startIdx += 1) {
    if (!wordMatches(index.words[startIdx]!, firstTarget)) continue;

    // Walk forward greedily matching as many target words in order as possible.
    let matchedCount = 1;
    let endIdx = startIdx;
    let cursor = startIdx + 1;
    const windowEnd = Math.min(index.words.length, startIdx + maxSpan);
    for (let t = 1; t < targetWords.length && cursor < windowEnd; t += 1) {
      const target = targetWords[t]!;
      const lookaheadEnd = Math.min(windowEnd, cursor + 8);
      for (let probe = cursor; probe < lookaheadEnd; probe += 1) {
        if (wordMatches(index.words[probe]!, target)) {
          matchedCount += 1;
          endIdx = probe;
          cursor = probe + 1;
          break;
        }
      }
    }

    // If the tail matched earlier or a later occurrence of lastTarget fits better, allow extending to lastTarget.
    if (targetWords.length > 1 && !wordMatches(index.words[endIdx]!, lastTarget)) {
      const tailSearchEnd = Math.min(index.words.length, startIdx + maxSpan);
      for (let probe = endIdx + 1; probe < tailSearchEnd; probe += 1) {
        if (wordMatches(index.words[probe]!, lastTarget)) {
          endIdx = probe;
          matchedCount += 1;
          break;
        }
      }
    }

    let contextScore = 0;
    for (let offset = 1; offset <= prefixWords.length; offset += 1) {
      const pWord = prefixWords[prefixWords.length - offset];
      const iWord = index.words[startIdx - offset];
      if (pWord && iWord && wordMatches(iWord, pWord)) contextScore += 2;
      else break;
    }
    for (let offset = 0; offset < suffixWords.length; offset += 1) {
      const sWord = suffixWords[offset];
      const iWord = index.words[endIdx + 1 + offset];
      if (sWord && iWord && wordMatches(iWord, sWord)) contextScore += 2;
      else break;
    }

    const totalScore = matchedCount * 4 + contextScore;
    const ratio = index.text.length > 0 ? index.words[startIdx]!.charStart / index.text.length : 0;
    const distance = Math.abs(ratio - relativeOffset);
    if (
      !best ||
      totalScore > best.score ||
      (totalScore === best.score && distance < best.distance)
    ) {
      best = {
        score: totalScore,
        distance,
        startLine: index.words[startIdx]!.startLine,
        endLine: index.words[endIdx]!.endLine,
      };
    }
  }

  if (!best) return null;
  // Require a meaningful match when the selection has multiple words.
  if (targetWords.length >= 3 && best.score < 8) return null;
  return clampRange(best.startLine, best.endLine, index.lineCount);
}

function matchStrippedLines(
  index: MarkdownSourceIndex,
  selected: string,
  relativeOffset: number,
): MarkdownLineRange | null {
  const words = queryWords(selected);
  const needle = selected.toLowerCase();
  const targetLine = Math.max(
    index.firstBodyLine,
    Math.min(index.lineCount, Math.round(relativeOffset * (index.lineCount - 1)) + 1),
  );

  let best: { line: number; score: number; distance: number } | null = null;
  for (let lineIdx = 0; lineIdx < index.strippedLines.length; lineIdx += 1) {
    const lineText = index.strippedLines[lineIdx]!.toLowerCase();
    if (!lineText) continue;
    let score = 0;
    if (lineText.includes(needle)) {
      score = 100 + needle.length;
    } else {
      for (const word of words) {
        if (lineText.includes(word)) score += 1;
      }
    }
    if (score === 0) continue;
    const lineNumber = lineIdx + 1;
    const distance = Math.abs(lineNumber - targetLine);
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { line: lineNumber, score, distance };
    }
  }

  if (!best) return null;
  // Try extending endLine if multiple stripped lines match the tail words.
  let endLine = best.line;
  if (words.length > 1) {
    const tailWord = words.at(-1)!;
    if (!index.strippedLines[best.line - 1]!.toLowerCase().includes(tailWord)) {
      for (
        let lineNumber = best.line + 1;
        lineNumber <= Math.min(index.lineCount, best.line + 20);
        lineNumber += 1
      ) {
        if (index.strippedLines[lineNumber - 1]!.toLowerCase().includes(tailWord)) {
          endLine = lineNumber;
          break;
        }
      }
    }
  }
  return clampRange(best.line, endLine, index.lineCount);
}

/**
 * Maps rendered text from a Markdown preview selection back to the 1-based
 * inclusive line range in `markdown`.
 */
export function resolveMarkdownSourceLineRange(
  markdown: string,
  query: MarkdownSelectionTextQuery,
): MarkdownLineRange | null {
  const selected = normalizeWhitespace(query.selectedText);
  if (!selected) return null;

  const index = buildMarkdownSourceIndex(markdown);
  if (index.lineCount === 0) return null;

  const prefix = normalizeWhitespace(query.prefix ?? "");
  const suffix = normalizeWhitespace(query.suffix ?? "");
  const relativeOffset = Math.max(0, Math.min(1, query.relativeOffset ?? 0.5));

  const exact = matchSubstringOccurrences(
    index.text,
    selected,
    index.charLines,
    index.lineCount,
    prefix,
    suffix,
    relativeOffset,
  );
  if (exact) return exact;

  const caseInsensitive = matchSubstringOccurrences(
    index.lowerText,
    selected.toLowerCase(),
    index.charLines,
    index.lineCount,
    prefix.toLowerCase(),
    suffix.toLowerCase(),
    relativeOffset,
  );
  if (caseInsensitive) return caseInsensitive;

  const byWords = matchWordSequence(index, selected, prefix, suffix, relativeOffset);
  if (byWords) return byWords;

  const byStripped = matchStrippedLines(index, selected, relativeOffset);
  if (byStripped) return byStripped;

  const fallbackLine = Math.max(
    index.firstBodyLine,
    Math.min(
      index.lineCount,
      index.firstBodyLine + Math.round(relativeOffset * (index.lineCount - index.firstBodyLine)),
    ),
  );
  return { startLine: fallbackLine, endLine: fallbackLine };
}

/**
 * Maps rendered text from a chunked Markdown footnotes section back to the
 * 1-based inclusive line range in the full file `contents`.
 */
export function resolveMarkdownFootnotesLineRange(
  contents: string,
  definitionsText: string,
  definitionSpans: ReadonlyArray<readonly [startOffset: number, length: number]>,
  query: MarkdownSelectionTextQuery,
): MarkdownLineRange | null {
  const localRange = resolveMarkdownSourceLineRange(definitionsText, query);
  if (!localRange) return null;

  const fileLineMap: number[] = [];
  for (const [spanIndex, [fileStart, length]] of definitionSpans.entries()) {
    const startLine = 1 + countLineBreaks(contents.slice(0, fileStart));
    const spanText = contents.slice(fileStart, fileStart + length);
    const spanLines = 1 + countLineBreaks(spanText);
    for (let offset = 0; offset < spanLines; offset += 1) {
      fileLineMap.push(startLine + offset);
    }
    if (spanIndex + 1 < definitionSpans.length) {
      // Footnote definitions are joined by "\n\n", adding one blank separator line between blocks.
      fileLineMap.push(startLine + spanLines - 1);
    }
  }

  if (fileLineMap.length === 0) return null;
  const startLine = fileLineMap[Math.min(localRange.startLine - 1, fileLineMap.length - 1)] ?? 1;
  const endLine =
    fileLineMap[Math.min(localRange.endLine - 1, fileLineMap.length - 1)] ?? startLine;
  const totalLines = 1 + countLineBreaks(contents);
  return clampRange(startLine, endLine, totalLines);
}
