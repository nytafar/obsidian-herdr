/**
 * Package entry, Node only: a transcript read from this machine's disk, tail
 * first (`LocalTranscriptSource`). The one entry that needs Node; it installs
 * plain Node as the host (`./nodeHost.ts`) before anything else loads.
 */
// First: `../timers.ts`, which the source loads, asks the host for `node:timers` at load.
import './nodeHost';

export { installNodeHost, NODE_HOST } from './nodeHost';
export { useNodeHost, type NodeHost } from '../nodeOnDemand';
export * from '../native/transcriptSource';
