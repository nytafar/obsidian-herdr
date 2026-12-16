/**
 * Package entry: reading a transcript through hc (`file.read` on the machine
 * that holds it), newest lines first, with its cache. No Obsidian, no Node:
 * the requester is passed in. The source's own types (`TranscriptSource`,
 * `TranscriptStream`, …) come with it; the reader of a file on this machine's
 * disk is `./transcripts-node.ts`.
 */
export * from '../hc/transcriptSource';
export * from '../hc/transcriptCache';
export type * from '../native/transcriptSource';
