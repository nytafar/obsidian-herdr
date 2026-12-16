/**
 * Package entry: the hc client. Frames, the connection, the client and its
 * streams. No Obsidian, no Node: the socket is passed in.
 */
export * from '../hc/frames';
export * from '../hc/connection';
export * from '../hc/client';
export * from '../hc/streams';
// Both the connection and the client name their timers `HcTimers`.
export type { HcTimers } from '../hc/connection';
export type { HcTimers as HcClientTimers } from '../hc/client';
