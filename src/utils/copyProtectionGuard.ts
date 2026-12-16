/**
 * PMS Anti-Copy / Anti-Inspect Protection Guard
 *
 * Blocks unauthorized copying/cloning of the PMS interface, source code, and assets
 * (right-click Inspect/Save, View Source, DevTools shortcuts, full-page Ctrl/Cmd+A scrape,
 * Save Page, and UI/image drag-copying) while explicitly preserving normal clipboard
 * Copy, Cut, and Paste workflows (Ctrl/Cmd+C/X/V, input context-menu paste, and
 * intentional drag-and-drop controls).
 *
 * Purely UI/browser-interaction protection — never alters PMS business logic.
 */

export interface TargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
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

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as TargetLike;

  if (el.isContentEditable === true) return true;

  const editableAttr = el.getAttribute?.('contenteditable');
  if (editableAttr === '' || editableAttr === 'true' || editableAttr === 'plaintext-only') {
    return true;
  }

  if (typeof el.closest === 'function') {
    const ceAncestor = el.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [data-allow-select-all="true"]');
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

export function shouldBlockContextMenu(target: unknown): boolean {
  // Preserve right-click Copy/Cut/Paste inside text inputs, textareas, and editable fields
  if (isEditableTarget(target)) return false;
  return true;
}

export function shouldBlockKeyDown(event: KeyEventLike): boolean {
  const key = String(event?.key || '').toLowerCase();
  const ctrl = Boolean(event?.ctrlKey);
  const meta = Boolean(event?.metaKey);
  const shift = Boolean(event?.shiftKey);
  const alt = Boolean(event?.altKey);
  const mod = ctrl || meta;

  // Always allow standard clipboard Copy, Cut, and Paste shortcuts everywhere
  if (mod && !alt && (key === 'c' || key === 'v' || key === 'x') && !shift) {
    return false;
  }
  if (mod && shift && key === 'v' && !alt) {
    // Allow "Paste without formatting" (Ctrl+Shift+V / Cmd+Shift+V)
    return false;
  }
  if ((ctrl || shift) && !alt && !meta && key === 'insert') {
    // Allow legacy Ctrl+Insert (copy) & Shift+Insert (paste)
    return false;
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
  if (mod && !shift && !alt && key === 'a' && !isEditableTarget(event?.target)) {
    return true;
  }

  return false;
}

export function shouldBlockDragStart(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as TargetLike;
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

  const handleKeyDown = (e: KeyboardEvent) => {
    if (shouldBlockKeyDown(e)) {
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
  targetWin.addEventListener('keydown', handleKeyDown, true);
  targetDoc.addEventListener('dragstart', handleDragStart, true);

  return () => {
    targetDoc.removeEventListener('contextmenu', handleContextMenu, true);
    targetWin.removeEventListener('keydown', handleKeyDown, true);
    targetDoc.removeEventListener('dragstart', handleDragStart, true);
  };
}
