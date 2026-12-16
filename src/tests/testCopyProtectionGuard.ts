import assert from 'node:assert/strict';
import {
  isCopyAllowedTarget,
  isEditableTarget,
  shouldBlockClipboardAction,
  shouldBlockContextMenu,
  shouldBlockDragStart,
  shouldBlockKeyDown,
  shouldBlockSelectStart,
} from '../utils/copyProtectionGuard.ts';

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`FAIL: ${name}\n  -> ${err?.message || err}`);
  }
}

const makeEl = (
  tagName: string,
  attrs: Record<string, string | null> = {},
  extras: Partial<{
    isContentEditable: boolean;
    closestMatch: boolean;
    type: string;
    classes: string[];
    nodeType: number;
    parentElement: any;
  }> = {}
) => ({
  nodeType: extras.nodeType ?? 1,
  parentElement: extras.parentElement ?? null,
  tagName,
  type: extras.type ?? attrs.type ?? undefined,
  isContentEditable: extras.isContentEditable ?? false,
  classList: {
    contains: (token: string) => Boolean(extras.classes?.includes(token)),
  },
  getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
  closest: () => (extras.closestMatch ? ({ tagName: 'DIV' } as any) : null),
});

console.log('=== Copy Protection Guard Suite (Anti-Interface Highlight & Copy) ===');

check('CP-1: Blocks Ctrl/Cmd + C, X, Ctrl+Insert on UI interface while allowing Copy/Cut in inputs & Paste everywhere', () => {
  const nonEditable = makeEl('DIV');
  const heading = makeEl('H2');
  const input = makeEl('INPUT', { type: 'text' });
  const textarea = makeEl('TEXTAREA');
  const copyToken = makeEl('SPAN', { 'data-allow-copy': 'true' });

  // Copy/Cut blocked on general app UI
  for (const key of ['c', 'x', 'C', 'X']) {
    assert.equal(shouldBlockKeyDown({ key, ctrlKey: true, target: nonEditable }), true);
    assert.equal(shouldBlockKeyDown({ key, metaKey: true, target: heading }), true);
  }
  assert.equal(shouldBlockKeyDown({ key: 'Insert', ctrlKey: true, target: nonEditable }), true);

  // Copy/Cut allowed inside inputs, textareas, and explicit copy tokens
  for (const target of [input, textarea, copyToken]) {
    assert.equal(shouldBlockKeyDown({ key: 'c', ctrlKey: true, target }), false);
    assert.equal(shouldBlockKeyDown({ key: 'x', metaKey: true, target }), false);
    assert.equal(shouldBlockKeyDown({ key: 'Insert', ctrlKey: true, target }), false);
  }

  // Paste allowed everywhere
  for (const target of [nonEditable, input, textarea]) {
    assert.equal(shouldBlockKeyDown({ key: 'v', ctrlKey: true, target }), false);
    assert.equal(shouldBlockKeyDown({ key: 'v', metaKey: true, target }), false);
    assert.equal(shouldBlockKeyDown({ key: 'v', ctrlKey: true, shiftKey: true, target }), false);
    assert.equal(shouldBlockKeyDown({ key: 'Insert', shiftKey: true, target }), false);
  }
});

check('CP-2: Blocks selectstart, copy, and cut events on UI write-ups & Text nodes while preserving inputs & select-all tokens', () => {
  const uiDiv = makeEl('DIV');
  const uiTextNode = makeEl('#text', {}, { nodeType: 3, parentElement: makeEl('P') });
  const input = makeEl('INPUT', { type: 'text' });
  const selectAllSpan = makeEl('SPAN', {}, { classes: ['select-all'] });
  const textInsideSelectAll = makeEl('#text', {}, { nodeType: 3, parentElement: selectAllSpan });

  assert.equal(shouldBlockSelectStart(uiDiv), true);
  assert.equal(shouldBlockSelectStart(uiTextNode), true);
  assert.equal(shouldBlockClipboardAction(uiDiv, uiDiv, uiTextNode), true);

  assert.equal(isCopyAllowedTarget(input), true);
  assert.equal(shouldBlockSelectStart(input), false);
  assert.equal(shouldBlockClipboardAction(input), false);

  assert.equal(shouldBlockSelectStart(selectAllSpan), false);
  assert.equal(shouldBlockSelectStart(textInsideSelectAll), false);
  assert.equal(shouldBlockClipboardAction(uiDiv, uiDiv, textInsideSelectAll), false);
});

check('CP-3: Blocks DevTools, Inspect Element, View Source, and Save Page shortcuts', () => {
  const div = makeEl('DIV');
  assert.equal(shouldBlockKeyDown({ key: 'F12', target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 'I', ctrlKey: true, shiftKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 'J', ctrlKey: true, shiftKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 'C', ctrlKey: true, shiftKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 'i', metaKey: true, altKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 'u', ctrlKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 's', ctrlKey: true, target: div }), true);
  assert.equal(shouldBlockKeyDown({ key: 's', metaKey: true, target: div }), true);
});

check('CP-4: Blocks full-page Ctrl/Cmd+A on non-editable UI while allowing it in inputs/textareas/contenteditable', () => {
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('DIV') }), true);
  assert.equal(shouldBlockKeyDown({ key: 'a', metaKey: true, target: makeEl('TABLE') }), true);
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('INPUT', { type: 'text' }) }), false);
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('TEXTAREA') }), false);
  assert.equal(shouldBlockKeyDown({ key: 'a', metaKey: true, target: makeEl('DIV', {}, { isContentEditable: true }) }), false);
});

check('CP-5: Blocks right-click contextmenu on PMS pages while keeping native right-click Paste/Copy inside inputs', () => {
  assert.equal(shouldBlockContextMenu(makeEl('DIV')), true);
  assert.equal(shouldBlockContextMenu(makeEl('TD')), true);
  assert.equal(shouldBlockContextMenu(makeEl('IMG')), true);
  assert.equal(shouldBlockContextMenu(makeEl('INPUT', { type: 'checkbox' })), true);

  assert.equal(isEditableTarget(makeEl('INPUT', { type: 'text' })), true);
  assert.equal(shouldBlockContextMenu(makeEl('INPUT', { type: 'text' })), false);
  assert.equal(shouldBlockContextMenu(makeEl('TEXTAREA')), false);
  assert.equal(shouldBlockContextMenu(makeEl('DIV', { contenteditable: 'true' })), false);
});

check('CP-6: Blocks dragging images/SVGs/text out while preserving explicit draggable blocks', () => {
  assert.equal(shouldBlockDragStart(makeEl('IMG')), true);
  assert.equal(shouldBlockDragStart(makeEl('SVG')), true);
  assert.equal(shouldBlockDragStart(makeEl('A')), true);
  assert.equal(shouldBlockDragStart(makeEl('DIV')), true);
  assert.equal(shouldBlockDragStart(makeEl('DIV', { draggable: 'true' })), false);
  assert.equal(shouldBlockDragStart(makeEl('SPAN', {}, { closestMatch: true })), false);
});

console.log(`Summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
