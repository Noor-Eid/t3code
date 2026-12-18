import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { usePortalContainer } from "~/components/ui/portal-container";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import {
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";

import { formatFileCommentRange } from "./fileCommentAnnotations";
import {
  type FileLineSelectionRange,
  type FileSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";

export interface MarkdownPreviewCommentDraft {
  readonly id: string;
  readonly range: FileLineSelectionRange;
  readonly domRange: Range;
  readonly rowIndices: readonly number[];
  readonly placement: FileSelectionPlacement;
  readonly resetKey: string;
}

const DRAFT_HIGHLIGHT_NAME = "t3-markdown-comment-draft";
const DRAFT_HIGHLIGHT_ATTR = "data-markdown-comment-highlights";

export function MarkdownPreviewCommentPopover({
  container,
  draft,
  environmentId,
  projectId,
  relativePath,
  ownerKeyPrefix,
  onCancel,
  onSubmit,
  onQuote,
}: {
  readonly container: HTMLElement | null;
  readonly draft: MarkdownPreviewCommentDraft;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly relativePath: string;
  readonly ownerKeyPrefix: string;
  readonly onCancel: () => void;
  readonly onSubmit: (text: string) => void;
  readonly onQuote: (text: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [draftText, setDraftText] = useState("");
  const isDraftEmpty = useEffectEvent(() => draftText.trim().length === 0);
  const handleCancel = useEffectEvent(() => onCancel());

  const placePopover = useEffectEvent(() => {
    const popover = popoverRef.current;
    if (!popover || !container) return;

    const bounds = container.getBoundingClientRect();
    const livePlacement = draft.domRange.startContainer.isConnected
      ? resolveVisibleSelectionPlacement(bounds, Array.from(draft.domRange.getClientRects()))
      : null;

    if (livePlacement === null && draft.domRange.startContainer.isConnected) {
      popover.style.visibility = "hidden";
      popover.style.pointerEvents = "none";
      return;
    }

    popover.style.visibility = "";
    popover.style.pointerEvents = "";
    const placement = livePlacement ?? { ...draft.placement, bounds };
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    popover.style.left = "0px";
    popover.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...placement,
      release: null,
      size: { width: popover.offsetWidth, height: popover.offsetHeight },
      viewport,
    });
    popover.style.left = `${position.x}px`;
    popover.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures and places the floating comment popover beside the selected passage before paint
  useLayoutEffect(() => {
    placePopover();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the draft highlight, scroll position sync, and outside-click dismissal active while the popover is open
  useEffect(() => {
    if (!container) return;
    const doc = container.ownerDocument;
    const ownerView = doc.defaultView;
    const registry = ownerView?.CSS?.highlights;
    let highlight: Highlight | null = null;

    if (ownerView?.Highlight && registry && !draft.domRange.collapsed) {
      const existing = registry.get(DRAFT_HIGHLIGHT_NAME);
      highlight = existing ?? new ownerView.Highlight();
      highlight.add(draft.domRange);
      if (!existing) {
        registry.set(DRAFT_HIGHLIGHT_NAME, highlight);
      }
      container.setAttribute(DRAFT_HIGHLIGHT_ATTR, "");
    }

    let frame: number | null = null;
    const schedulePlace = () => {
      if (frame !== null) ownerView?.cancelAnimationFrame(frame);
      frame =
        ownerView?.requestAnimationFrame(() => {
          frame = null;
          placePopover();
        }) ?? null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (popoverRef.current && target instanceof Node && popoverRef.current.contains(target)) {
        return;
      }
      if (
        isElementOfAnyWindow(target) &&
        target.closest('[data-slot="popover-popup"], [role="dialog"]')
      ) {
        return;
      }
      if (isDraftEmpty()) {
        handleCancel();
      }
    };

    container.addEventListener("scroll", schedulePlace, true);
    ownerView?.addEventListener("resize", schedulePlace);
    doc.addEventListener("pointerdown", handlePointerDown, true);

    return () => {
      if (frame !== null) ownerView?.cancelAnimationFrame(frame);
      container.removeEventListener("scroll", schedulePlace, true);
      ownerView?.removeEventListener("resize", schedulePlace);
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      if (highlight) {
        highlight.delete(draft.domRange);
        if (highlight.size === 0 && registry?.get(DRAFT_HIGHLIGHT_NAME) === highlight) {
          registry.delete(DRAFT_HIGHLIGHT_NAME);
        }
      }
      container.removeAttribute(DRAFT_HIGHLIGHT_ATTR);
    };
  }, [container, draft]);

  const rangeLabel = formatFileCommentRange(draft.range.startLine, draft.range.endLine, messages);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={gt`Comment on selection`}
      data-markdown-comment-popover=""
      className="fixed z-50 w-[min(24rem,calc(100vw-1rem))] rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground">{relativePath}</span>
        <span className="shrink-0 font-mono">{rangeLabel}</span>
      </div>
      <DiffCommentAnnotation
        environmentId={environmentId}
        projectId={projectId}
        ownerKey={JSON.stringify([ownerKeyPrefix, draft.id])}
        kind="draft"
        rangeLabel={rangeLabel}
        text={draftText}
        onTextChange={setDraftText}
        onCancel={onCancel}
        onComment={onSubmit}
        secondaryAction={{
          label: gt({ context: "verb, quotes selected code into the prompt" })`Quote`,
          icon: <QuoteIcon className="size-3" aria-hidden="true" />,
          allowEmpty: true,
          onAction: onQuote,
        }}
      />
    </div>,
    portalContainer ?? view.document.body,
  );
}
