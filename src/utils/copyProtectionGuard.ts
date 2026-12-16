/**
 * PMS Anti-Copy / Anti-Inspect Protection Guard
 *
 * Blocks highlighting, selecting, and copying the PMS interface, write-ups, layout,
 * source code, and media assets (`selectstart`, `copy`, `cut`, right-click menu,
 * `Ctrl/Cmd+C/X/A/U/S`, DevTools shortcuts, and drag-copying) while explicitly
 * preserving normal clipboard Copy/Cut/Paste inside form inputs, textareas,
 * editable fields, and explicit operational copy tokens.
 *
 * Purely UI/browser-interaction protection — never alters PMS business logic.
 */

export interface TargetLike {
  nodeType?: number;
  parentElement?: TargetLike | null;
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  classList?: { contains?: (token: string) => boolean };
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => TargetLike | null;
}

export interface KeyEventLike {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'range',
  'color',
  'file',
  'image',
  'hidden',
]);

const ALLOW_COPY_SELECTOR =
  '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [data-allow-select-all="true"], [data-allow-copy="true"], .allow-text-select, .select-all';

function resolveElementTarget(target: unknown): TargetLike | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as TargetLike;
  // Text nodes (nodeType === 3) can be event.target for selectstart; resolve parentElement cleanly.
  if (el.nodeType === 3) {
    return el.parentElement ?? null;
  }
  return el;
}

export function isEditableTarget(target: unknown): boolean {
  const el = resolveElementTarget(target);
  if (!el) return false;

  if (el.isContentEditable === true) return true;

  const editableAttr = el.getAttribute?.('contenteditable');
  if (editableAttr === '' || editableAttr === 'true' || editableAttr === 'plaintext-only') {
    return true;
  }

  if (typeof el.closest === 'function') {
    const ceAncestor = el.closest(
      '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [data-allow-select-all="true"]'
    );
    if (ceAncestor) return true;
  }

  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = String(el.type || el.getAttribute?.('type') || 'text').toLowerCase().trim();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  return false;
}

export function isCopyAllowedTarget(target: unknown): boolean {
  if (isEditableTarget(target)) return true;

  const el = resolveElementTarget(target);
  if (!el) return false;

  if (
    el.getAttribute?.('data-allow-copy') === 'true' ||
    el.getAttribute?.('data-allow-select-all') === 'true' ||
    el.classList?.contains?.('select-all') ||
    el.classList?.contains?.('allow-text-select')
  ) {
    return true;
  }

  if (typeof el.closest === 'function' && el.closest(ALLOW_COPY_SELECTOR)) {
    return true;
  }

  return false;
}

export function shouldBlockContextMenu(target: unknown): boolean {
  // Preserve right-click Copy/Cut/Paste inside text inputs, textareas, and editable/copyable tokens
  if (isCopyAllowedTarget(target)) return false;
  return true;
}

export function shouldBlockSelectStart(target: unknown): boolean {
  if (isCopyAllowedTarget(target)) return false;
  return true;
}

export function shouldBlockClipboardAction(
  target: unknown,
  activeElement?: unknown,
  selectionAnchorNode?: unknown
): boolean {
  if (isCopyAllowedTarget(target)) return false;
  if (activeElement && isCopyAllowedTarget(activeElement)) return false;
  if (selectionAnchorNode && isCopyAllowedTarget(selectionAnchorNode)) return false;
  return true;
}

export function shouldBlockKeyDown(event: KeyEventLike, activeElement?: unknown): boolean {
  const key = String(event?.key || '').toLowerCase();
  const ctrl = Boolean(event?.ctrlKey);
  const meta = Boolean(event?.metaKey);
  const shift = Boolean(event?.shiftKey);
  const alt = Boolean(event?.altKey);
  const mod = ctrl || meta;

  const canCopyHere =
    isCopyAllowedTarget(event?.target) || (activeElement ? isCopyAllowedTarget(activeElement) : false);

  // Always allow Paste shortcuts so staff can paste into any PMS field/search
  if (mod && !alt && key === 'v' && !shift) {
    return false;
  }
  if (mod && shift && key === 'v' && !alt) {
    return false;
  }
  if (shift && !alt && !ctrl && !meta && key === 'insert') {
    return false;
  }

  // Allow Copy / Cut ONLY inside editable fields or explicit copy tokens; block copying UI write-ups
  if (mod && !alt && (key === 'c' || key === 'x') && !shift) {
    return !canCopyHere;
  }
  if (ctrl && !alt && !meta && !shift && key === 'insert') {
    return !canCopyHere;
  }

  // Block DevTools / Inspect / View Source shortcuts
  if (key === 'f12') return true;

  // Windows / Linux DevTools: Ctrl+Shift+I / J / C / K
  if (ctrl && shift && !meta && (key === 'i' || key === 'j' || key === 'c' || key === 'k')) {
    return true;
  }

  // macOS DevTools & View Source: Cmd+Option+I / J / C / U
  if (meta && alt && (key === 'i' || key === 'j' || key === 'c' || key === 'u')) {
    return true;
  }

  // View Page Source (Ctrl/Cmd+U) & Save Page As (Ctrl/Cmd+S)
  if (mod && !shift && !alt && (key === 'u' || key === 's')) {
    return true;
  }

  // Block full-page Select All (Ctrl/Cmd+A) outside inputs/textareas/editable regions
  if (mod && !shift && !alt && key === 'a' && !canCopyHere) {
    return true;
  }

  return false;
}

export function shouldBlockDragStart(target: unknown): boolean {
  const el = resolveElementTarget(target);
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();

  // Always block dragging images, SVGs, canvases, or anchor assets directly off the page
  if (tag === 'IMG' || tag === 'SVG' || tag === 'CANVAS' || tag === 'A') {
    return true;
  }

  // Allow intentional HTML5 drag-and-drop controls (e.g., Email Template BlockEditor cards)
  const draggableAttr = el.getAttribute?.('draggable');
  if (draggableAttr === 'true' || draggableAttr === '') return false;
  if (typeof el.closest === 'function' && el.closest('[draggable="true"]')) {
    return false;
  }

  // Block dragging general DOM/text selections out of the PMS
  return true;
}

export function installCopyProtectionGuard(
  targetDoc: Document = document,
  targetWin: Window = window
): () => void {
  const handleContextMenu = (e: MouseEvent) => {
    if (shouldBlockContextMenu(e.target)) {
      e.preventDefault();
    }
  };

  const handleSelectStart = (e: Event) => {
    if (shouldBlockSelectStart(e.target)) {
      e.preventDefault();
    }
  };

  const handleClipboard = (e: ClipboardEvent) => {
    const anchorNode = targetWin.getSelection?.()?.anchorNode ?? null;
    if (shouldBlockClipboardAction(e.target, targetDoc.activeElement, anchorNode)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (shouldBlockKeyDown(e, targetDoc.activeElement)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleDragStart = (e: DragEvent) => {
    if (shouldBlockDragStart(e.target)) {
      e.preventDefault();
    }
  };

  targetDoc.addEventListener('contextmenu', handleContextMenu, true);
  targetDoc.addEventListener('selectstart', handleSelectStart, true);
  targetDoc.addEventListener('copy', handleClipboard, true);
  targetDoc.addEventListener('cut', handleClipboard, true);
  targetWin.addEventListener('keydown', handleKeyDown, true);
  targetDoc.addEventListener('dragstart', handleDragStart, true);

  return () => {
    targetDoc.removeEventListener('contextmenu', handleContextMenu, true);
    targetDoc.removeEventListener('selectstart', handleSelectStart, true);
    targetDoc.removeEventListener('copy', handleClipboard, true);
    targetDoc.removeEventListener('cut', handleClipboard, true);
    targetWin.removeEventListener('keydown', handleKeyDown, true);
    targetDoc.removeEventListener('dragstart', handleDragStart, true);
  };
}
