import {
  resolveMarkdownFootnotesLineRange,
  resolveMarkdownSourceLineRange,
  type MarkdownLineRange,
  type MarkdownSelectionTextQuery,
} from "@t3tools/shared/markdownLineRange";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { MARKDOWN_CHROME_SELECTOR, mathWrapperOf } from "~/markdown-clipboard";

import {
  type FileSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";

export type MarkdownPreviewRowInfo =
  | {
      readonly kind: "chunk";
      readonly index: number;
      readonly text: string;
      readonly startLine: number;
    }
  | {
      readonly kind: "footnotes";
      readonly index: number;
      readonly definitionsText: string;
      readonly definitionSpans: ReadonlyArray<readonly [number, number]>;
    };

export interface ResolvedMarkdownSelection {
  readonly range: MarkdownLineRange;
  readonly placement: FileSelectionPlacement;
  readonly domRange: Range;
  readonly rowIndices: readonly number[];
}

const CONTROL_SELECTOR =
  "input, textarea, select, [contenteditable], button:not(.chat-markdown-file-link), [role=button]:not(.chat-markdown-file-link)";
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, ${MARKDOWN_CHROME_SELECTOR}, [hidden], [aria-hidden=true], script, style, template, noscript, svg, [data-footnote-ref], [data-footnote-backref], [data-markdown-alert-label], [data-thread-find-ignore]`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

type TextChunk = {
  readonly node: Text | Element;
  readonly start: number;
  readonly end: number;
};

function stripMathDelimiters(copyValue: string): string {
  const trimmed = copyValue.trim();
  if (trimmed.startsWith("\\(") && trimmed.endsWith("\\)")) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith("\\[") && trimmed.endsWith("\\]")) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

function elementOf(node: Node): Element | null {
  return isElementOfAnyWindow(node) ? node : node.parentElement;
}

function excludedAncestor(node: Node): Element | null {
  const element = elementOf(node);
  if (!element) return null;
  const math = mathWrapperOf(element);
  if (math) return math.parentElement?.closest(EXCLUDED_SELECTOR) ?? null;
  return element.closest(EXCLUDED_SELECTOR);
}

function isUnselectableText(node: Text): boolean {
  const element = mathWrapperOf(node.parentElement) ?? node.parentElement;
  if (!element || element.closest(EXCLUDED_SELECTOR)) return true;
  const view = element.ownerDocument?.defaultView;
  return !!view && view.getComputedStyle(element).userSelect === "none";
}

function selectedBoundary(range: Range, node: Node, last: boolean): Text | Element | null {
  if (!range.intersectsNode(node)) return null;
  if (isElementOfAnyWindow(node)) {
    if (node.matches("[data-markdown-math]")) {
      return excludedAncestor(node) ? null : node;
    }
    if (node.matches(EXCLUDED_SELECTOR)) return null;
  }
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    return start < end && !isUnselectableText(text) ? text : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedBoundary(range, child, last);
    if (boundary !== null) return boundary;
  }
  return null;
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  return (
    !range.collapsed &&
    root.contains(range.startContainer) &&
    root.contains(range.endContainer) &&
    excludedAncestor(range.startContainer) === null &&
    excludedAncestor(range.endContainer) === null
  );
}

function readScopeText(scope: HTMLElement): { text: string; chunks: TextChunk[] } {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let length = 0;
  let separator = false;

  const append = (node: Text | Element, value: string) => {
    if (!value) return;
    if (separator && length > 0) {
      parts.push("\n");
      length += 1;
    }
    separator = false;
    chunks.push({ node, start: length, end: length + value.length });
    parts.push(value);
    length += value.length;
  };

  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data);
      return;
    }
    if (!isElementOfAnyWindow(node)) return;
    if (node.matches("[data-markdown-math]")) {
      append(node, stripMathDelimiters(node.getAttribute("data-markdown-copy") ?? ""));
      return;
    }
    if (node.matches(EXCLUDED_SELECTOR)) return;
    const block = node.matches(BLOCK_SELECTOR);
    if (block || node.tagName === "BR") separator = true;
    for (const child of node.childNodes) visit(child);
    if (block) separator = true;
  };

  visit(scope);
  return { text: parts.join(""), chunks };
}

function extractMarkdownSelectionQuery(
  scope: HTMLElement,
  range: Range,
): MarkdownSelectionTextQuery | null {
  const stream = readScopeText(scope);
  let rawStart: number | null = null;
  let rawEnd = 0;

  for (const chunk of stream.chunks) {
    if (!range.intersectsNode(chunk.node)) continue;
    const chunkLength = chunk.end - chunk.start;
    const start =
      range.startContainer === chunk.node
        ? Math.max(0, Math.min(chunkLength, range.startOffset))
        : 0;
    const end =
      range.endContainer === chunk.node
        ? Math.max(0, Math.min(chunkLength, range.endOffset))
        : chunkLength;
    if (start >= end) continue;
    rawStart ??= chunk.start + start;
    rawEnd = chunk.start + end;
  }

  if (rawStart === null || rawEnd <= rawStart) return null;
  const selectedText = stream.text.slice(rawStart, rawEnd);
  if (!selectedText.trim()) return null;

  return {
    selectedText,
    prefix: stream.text.slice(Math.max(0, rawStart - 200), rawStart),
    suffix: stream.text.slice(rawEnd, Math.min(stream.text.length, rawEnd + 200)),
    relativeOffset: stream.text.length > 0 ? rawStart / stream.text.length : 0.5,
  };
}

function resolveRowRange(
  row: MarkdownPreviewRowInfo,
  contents: string,
  query: MarkdownSelectionTextQuery,
): MarkdownLineRange | null {
  if (row.kind === "footnotes") {
    return resolveMarkdownFootnotesLineRange(
      contents,
      row.definitionsText,
      row.definitionSpans,
      query,
    );
  }
  const local = resolveMarkdownSourceLineRange(row.text, query);
  if (!local) return null;
  return {
    startLine: row.startLine + local.startLine - 1,
    endLine: row.startLine + local.endLine - 1,
  };
}

function resolveAlertFallbackRange(
  scope: HTMLElement,
  range: Range,
  row: MarkdownPreviewRowInfo | undefined,
  contents: string,
): MarkdownLineRange | null {
  const alertEl =
    elementOf(range.startContainer)?.closest<HTMLElement>("[data-markdown-alert]") ??
    elementOf(range.endContainer)?.closest<HTMLElement>("[data-markdown-alert]");
  if (!alertEl || !scope.contains(alertEl)) return null;
  const stream = readScopeText(alertEl);
  if (!stream.text.trim()) return null;
  const query: MarkdownSelectionTextQuery = {
    selectedText: stream.text.trim().slice(0, 160),
    relativeOffset: 0.5,
  };
  return row
    ? resolveRowRange(row, contents, query)
    : resolveMarkdownSourceLineRange(contents, query);
}

/**
 * Resolves the active browser selection inside a rendered Markdown container
 * to a 1-based inclusive source line range and visible floating toolbar placement.
 */
export function resolveRenderedMarkdownSelection(input: {
  readonly container: HTMLElement;
  readonly selection: Selection | null;
  readonly contents: string;
  readonly rows?: ReadonlyArray<MarkdownPreviewRowInfo> | undefined;
}): ResolvedMarkdownSelection | null {
  const { container, selection, contents, rows } = input;
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;

  const range = selection.getRangeAt(0).cloneRange();
  if (!range.intersectsNode(container)) return null;

  const first = selectedBoundary(range, range.commonAncestorContainer, false);
  const last = selectedBoundary(range, range.commonAncestorContainer, true);
  if (first === null || last === null) return null;

  const startFormula = isElementOfAnyWindow(first) ? first : mathWrapperOf(first.parentElement);
  const endFormula = isElementOfAnyWindow(last) ? last : mathWrapperOf(last.parentElement);

  if (startFormula) {
    range.setStartBefore(startFormula);
  } else if (first instanceof Text) {
    range.setStart(first, first === range.startContainer ? range.startOffset : 0);
  }
  if (endFormula) {
    range.setEndAfter(endFormula);
  } else if (last instanceof Text) {
    range.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  }

  if (!isUsableRange(container, range)) return null;

  const bounds = container.getBoundingClientRect();
  const placement = resolveVisibleSelectionPlacement(bounds, Array.from(range.getClientRects()));
  if (!placement) return null;

  const startRowEl = elementOf(first)?.closest<HTMLElement>("[data-markdown-find-row]") ?? null;
  const endRowEl = elementOf(last)?.closest<HTMLElement>("[data-markdown-find-row]") ?? null;
  const startRowIndex =
    startRowEl && container.contains(startRowEl)
      ? Number(startRowEl.dataset.markdownFindRow)
      : Number.NaN;
  const endRowIndex =
    endRowEl && container.contains(endRowEl)
      ? Number(endRowEl.dataset.markdownFindRow)
      : Number.NaN;

  let resolvedRange: MarkdownLineRange | null = null;
  const rowIndices: number[] = [];

  if (
    rows &&
    startRowEl &&
    endRowEl &&
    Number.isInteger(startRowIndex) &&
    Number.isInteger(endRowIndex) &&
    rows[startRowIndex] &&
    rows[endRowIndex]
  ) {
    const low = Math.min(startRowIndex, endRowIndex);
    const high = Math.max(startRowIndex, endRowIndex);
    for (let idx = low; idx <= high; idx += 1) rowIndices.push(idx);

    if (low === high) {
      const row = rows[low]!;
      const query = extractMarkdownSelectionQuery(startRowEl, range);
      resolvedRange = query
        ? resolveRowRange(row, contents, query)
        : resolveAlertFallbackRange(startRowEl, range, row, contents);
    } else {
      const doc = container.ownerDocument;
      const startPart = doc.createRange();
      startPart.selectNodeContents(startRowEl);
      startPart.setStart(range.startContainer, range.startOffset);

      const endPart = doc.createRange();
      endPart.selectNodeContents(endRowEl);
      endPart.setEnd(range.endContainer, range.endOffset);

      const startQuery = extractMarkdownSelectionQuery(startRowEl, startPart);
      const endQuery = extractMarkdownSelectionQuery(endRowEl, endPart);
      const startMatch = startQuery
        ? resolveRowRange(rows[low]!, contents, startQuery)
        : resolveAlertFallbackRange(startRowEl, range, rows[low]!, contents);
      const endMatch = endQuery
        ? resolveRowRange(rows[high]!, contents, endQuery)
        : resolveAlertFallbackRange(endRowEl, range, rows[high]!, contents);

      if (startMatch && endMatch) {
        resolvedRange = {
          startLine: Math.min(startMatch.startLine, endMatch.endLine),
          endLine: Math.max(startMatch.startLine, endMatch.endLine),
        };
      } else {
        resolvedRange = startMatch ?? endMatch;
      }
    }
  } else {
    const query = extractMarkdownSelectionQuery(container, range);
    resolvedRange = query
      ? resolveMarkdownSourceLineRange(contents, query)
      : resolveAlertFallbackRange(container, range, undefined, contents);
  }

  if (!resolvedRange) return null;
  return { range: resolvedRange, placement, domRange: range, rowIndices };
}
