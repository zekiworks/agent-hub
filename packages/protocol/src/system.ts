/** The one visible identity for notices produced by bus extensions and built-in services. */
export const SYSTEM_AGENT_ID = "system";

/** Internal source agents kept for compatibility and reply delivery, but hidden behind @system in participant lists. */
export const SYSTEM_SOURCE_AGENT_IDS = ["status", "task", "resources"] as const;

/**
 * The source of @system's reminders (Can #24370): "@system ping me tomorrow …" from a person is answered and, at the
 * time, posted as `remind> …`. The Hub writes them itself; no participant stands behind the source.
 */
export const REMIND_SYSTEM_SOURCE = "remind";
