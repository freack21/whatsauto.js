import { AutoWA } from "./AutoWA.js";
import { AuthStore, FileAuthStore } from "../Utils/auth-state.js";
import type { IWAutoSessionConfig } from "../Types/index.js";

export * from "./AutoWA.js";
export * from "./Groups.js";

export const sessions: Map<string, AutoWA> = new Map();

export const session = (sessionId: string) => sessions.get(sessionId);

export const sessionsList = () => Array.from(sessions.keys());

export async function deleteSession(sessionId: string) {
  const session = sessions.get(sessionId);

  if (!session) return false;

  try {
    await session.destroy(true);
    return true;
  } catch (error) {
    return false;
  }
}

export async function deleteAllSessions() {
  for (const sessionId of sessionsList()) {
    await deleteSession(sessionId);
  }
}

/** Session ids that have stored credentials (default store: folders in the credentials dir). */
export async function loadSessionNames(authStore: AuthStore = new FileAuthStore()) {
  return authStore.list();
}

/**
 * Start every session that has stored credentials. `options` is passed to each `AutoWA`
 * (use the same `authStore` the sessions were created with).
 */
export async function loadSessions(options: IWAutoSessionConfig = {}) {
  const store = options.authStore ?? new FileAuthStore();
  for (const sessionId of await store.list()) {
    if (sessions.has(sessionId)) continue;

    let client: AutoWA | undefined;
    try {
      client = new AutoWA(sessionId, { ...options, authStore: store });
      await client.initialize();
    } catch (error) {
      const msg = `Failed load session: ${(error as Error).message}`;
      if (client) {
        client.logger.error(msg);
        if (sessions.get(sessionId) === client) sessions.delete(sessionId);
      } else console.error(`[${sessionId}] ${msg}`);
    }
  }
}

export default AutoWA;
