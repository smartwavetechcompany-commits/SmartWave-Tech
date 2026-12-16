import assert from 'node:assert/strict';
import {
  isEditableTarget,
  shouldBlockContextMenu,
  shouldBlockDragStart,
  shouldBlockKeyDown,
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
  extras: Partial<{ isContentEditable: boolean; closestMatch: boolean; type: string }> = {}
) => ({
  tagName,
  type: extras.type ?? attrs.type ?? undefined,
  isContentEditable: extras.isContentEditable ?? false,
  getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
  closest: () => (extras.closestMatch ? ({ tagName: 'DIV' } as any) : null),
});

console.log('=== Copy Protection Guard Suite (Allow Copy & Paste) ===');

check('CP-1: Preserves Ctrl/Cmd + C, X, V, and Ctrl+Shift+V everywhere', () => {
  const nonEditable = makeEl('DIV');
  const input = makeEl('INPUT', { type: 'text' });

  for (const key of ['c', 'v', 'x', 'C', 'V', 'X']) {
    assert.equal(shouldBlockKeyDown({ key, ctrlKey: true, target: nonEditable }), false);
    assert.equal(shouldBlockKeyDown({ key, metaKey: true, target: nonEditable }), false);
    assert.equal(shouldBlockKeyDown({ key, ctrlKey: true, target: input }), false);
  }
  assert.equal(shouldBlockKeyDown({ key: 'v', ctrlKey: true, shiftKey: true, target: nonEditable }), false);
  assert.equal(shouldBlockKeyDown({ key: 'Insert', ctrlKey: true, target: nonEditable }), false);
  assert.equal(shouldBlockKeyDown({ key: 'Insert', shiftKey: true, target: input }), false);
});

check('CP-2: Blocks DevTools, Inspect Element, View Source, and Save Page shortcuts', () => {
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

check('CP-3: Blocks full-page Ctrl/Cmd+A on non-editable UI while allowing it in inputs/textareas/contenteditable', () => {
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('DIV') }), true);
  assert.equal(shouldBlockKeyDown({ key: 'a', metaKey: true, target: makeEl('TABLE') }), true);
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('INPUT', { type: 'text' }) }), false);
  assert.equal(shouldBlockKeyDown({ key: 'a', ctrlKey: true, target: makeEl('TEXTAREA') }), false);
  assert.equal(shouldBlockKeyDown({ key: 'a', metaKey: true, target: makeEl('DIV', {}, { isContentEditable: true }) }), false);
});

check('CP-4: Blocks right-click contextmenu on PMS pages while keeping native right-click Paste/Copy inside inputs', () => {
  assert.equal(shouldBlockContextMenu(makeEl('DIV')), true);
  assert.equal(shouldBlockContextMenu(makeEl('TD')), true);
  assert.equal(shouldBlockContextMenu(makeEl('IMG')), true);
  assert.equal(shouldBlockContextMenu(makeEl('INPUT', { type: 'checkbox' })), true);

  assert.equal(isEditableTarget(makeEl('INPUT', { type: 'text' })), true);
  assert.equal(shouldBlockContextMenu(makeEl('INPUT', { type: 'text' })), false);
  assert.equal(shouldBlockContextMenu(makeEl('TEXTAREA')), false);
  assert.equal(shouldBlockContextMenu(makeEl('DIV', { contenteditable: 'true' })), false);
});

check('CP-5: Blocks dragging images/SVGs/text out while preserving explicit draggable blocks', () => {
  assert.equal(shouldBlockDragStart(makeEl('IMG')), true);
  assert.equal(shouldBlockDragStart(makeEl('SVG')), true);
  assert.equal(shouldBlockDragStart(makeEl('A')), true);
  assert.equal(shouldBlockDragStart(makeEl('DIV')), true);
  assert.equal(shouldBlockDragStart(makeEl('DIV', { draggable: 'true' })), false);
  assert.equal(shouldBlockDragStart(makeEl('SPAN', {}, { closestMatch: true })), false);
});

console.log(`Summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
