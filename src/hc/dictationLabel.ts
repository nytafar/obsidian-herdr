/**
 * On the hidden terminal where Claude Code dictates (#199), the dictation
 * language it was started with. It runs in the vault's folder and is no agent
 * of the user's, so no list shows it. Its own file so the voice package
 * (`src/packages/voice.ts`) can name it without the whole hc model.
 */
export const LABEL_DICTATION = 'gjetr.dictation';
