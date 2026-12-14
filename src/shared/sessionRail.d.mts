export type SessionRoleName = "chat" | "terminal" | "job" | "subagent" | "routineRun" | "agentConversation" | "topicSource";
export const EMPTY_CHAT_GRACE_MS: number;
export function sessionRole(f: { sessionId?: string | null; jobRecord?: boolean; parentID?: string | null; routineRun?: boolean; agentHome?: boolean; topicSource?: boolean } | null | undefined): SessionRoleName;
export function isAgentHomeDir(directory: string | null | undefined, where: { roots?: ReadonlyArray<string>; leads?: ReadonlyArray<string> } | null | undefined): boolean;
export function isRootRole(role: string | null | undefined): boolean;
export function isHiddenEmptyChat(node: { role?: string; empty?: boolean; createdAt?: number } | null | undefined, now: number, isOpen: boolean): boolean;
