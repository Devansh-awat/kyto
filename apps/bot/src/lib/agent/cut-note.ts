const CUT_NOTE = ' … _(cut off here)_';
// A finished sentence, whatever markdown or bracket closes after it.
const SENTENCE_END = /[.!?…]["')*_`~\]]*\s*$/u;
const LIST_OR_TABLE_END = /\n\s*$|\|\s*$/u;

/**
 * What to add to a reply whose turn was aborted while it was being written. A
 * half sentence with nothing after it reads as kyto's whole answer (#231).
 */
export function cutNote(written: string): string {
  if (
    !written.trim() ||
    SENTENCE_END.test(written) ||
    LIST_OR_TABLE_END.test(written)
  ) {
    return '';
  }
  // Inside a code block the note would be part of the code.
  const openFence = (written.match(/^\s*```/gmu)?.length ?? 0) % 2 === 1;
  return openFence ? `\n\`\`\`\n${CUT_NOTE.trim()}` : CUT_NOTE;
}
