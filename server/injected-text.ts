/** A tag-wrapped block a harness adds to a user message: reminders, system updates, tool results, checkpoints. */
const INJECTED_BLOCK = /<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi;

/** Removes injected blocks, leaving what a person typed. */
export const withoutInjected = (text: string, replacement = ' ') => text.replace(INJECTED_BLOCK, replacement);

/** The injected blocks of a user message, in order. */
export const injectedBlocks = (text: string) => [...text.matchAll(INJECTED_BLOCK)].map(match => match[0]);
