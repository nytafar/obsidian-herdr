/**
 * Package entry: a session as a consumer holds it. A transcript source and a
 * parser joined into a conversation that loads tail first and pages backward
 * (`TranscriptConversation`), and the model that keeps one per agent
 * (`SessionModelRegistry`), with the agent formats it reads. No Obsidian; Node only
 * through `../nodeOnDemand.ts`, on first use, where a host is installed.
 */
export * from '../native/transcriptConversation';
export * from '../native/sessionModel';
export * from '../agents/format';
