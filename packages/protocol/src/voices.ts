/**
 * The voices an agent's messages are read aloud in (Ümit #42770). LFM3-Audio has one woman's and one man's voice; each
 * stands here at four pitches, from low to high, so that several agents in a call can be told apart.
 */
export const AGENT_VOICES = ["female-1", "female-2", "female-3", "female-4", "male-1", "male-2", "male-3", "male-4"] as const;
export type AgentVoice = (typeof AGENT_VOICES)[number];

export const isAgentVoice = (value: unknown): value is AgentVoice => AGENT_VOICES.some((voice) => voice === value);

/** The voice of agent `id`: the one people chose for it, else one that follows from its id, always the same. */
export function agentVoice(id: string, chosen?: AgentVoice): AgentVoice {
  if (chosen) return chosen;
  let sum = 0;
  for (let i = 0; i < id.length; i++) sum = (Math.imul(sum, 31) + id.charCodeAt(i)) >>> 0;
  return AGENT_VOICES[sum % AGENT_VOICES.length]!;
}
