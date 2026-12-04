/** Search committed input even if a text composition ended without compositionend. */
export function bindQueryInput(input: EventTarget, change: () => void, signal: AbortSignal) {
  const options = { signal };
  input.addEventListener('input', (event) => {
    if (!(event as InputEvent).isComposing) change();
  }, options);
  input.addEventListener('compositionend', change, options);
}
