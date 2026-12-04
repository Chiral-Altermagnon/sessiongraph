import test from 'node:test';
import assert from 'node:assert/strict';
import { bindQueryInput } from '../src/search/input';

const inputEvent = (isComposing?: boolean) => Object.assign(new Event('input'), isComposing === undefined ? {} : { isComposing });

test('search follows typed, pasted and cleared input after an interrupted composition', () => {
  const input = new EventTarget(), controller = new AbortController();
  let searches = 0;
  bindQueryInput(input, () => searches++, controller.signal);
  input.dispatchEvent(inputEvent(false));
  assert.equal(searches, 1);
  input.dispatchEvent(new Event('compositionstart'));
  input.dispatchEvent(inputEvent(true));
  assert.equal(searches, 1, 'uncommitted composition waits');
  // A native input method can stop composing without delivering compositionend.
  // The next committed input must search rather than retain the recent list.
  input.dispatchEvent(inputEvent(false));
  assert.equal(searches, 2, 'committed typing recovers without compositionend');
  input.dispatchEvent(inputEvent());
  assert.equal(searches, 3, 'plain input events also trigger search');
  input.dispatchEvent(inputEvent(false));
  assert.equal(searches, 4, 'clearing the query triggers search');
  controller.abort();
  input.dispatchEvent(inputEvent(false));
  input.dispatchEvent(new Event('compositionend'));
  assert.equal(searches, 4, 'disposing removes both listeners');
});

test('composition completion searches the final value without requiring another input event', () => {
  const input = new EventTarget(), controller = new AbortController();
  let searches = 0;
  bindQueryInput(input, () => searches++, controller.signal);
  input.dispatchEvent(new Event('compositionstart'));
  input.dispatchEvent(inputEvent(true));
  input.dispatchEvent(inputEvent(true));
  assert.equal(searches, 0);
  input.dispatchEvent(new Event('compositionend'));
  assert.equal(searches, 1);
  controller.abort();
});
