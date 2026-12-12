type EnterEvent = { key: string; keyCode: number; nativeEvent: { isComposing: boolean } }

/**
 * True for an Enter that should submit. A Japanese, Chinese or Korean keyboard also uses Enter to pick a word;
 * that Enter must not submit. Safari sends it with isComposing false but keyCode 229, so both are checked.
 */
export function isSubmitEnter(e: EnterEvent): boolean {
  return e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229
}
