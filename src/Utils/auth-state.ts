import fs from "fs";
import path from "path";
import { BufferJSON, initAuthCreds, proto } from "@whiskeysockets/baileys";
import type { AuthenticationState, SignalDataTypeMap } from "@whiskeysockets/baileys";
import { CREDENTIALS } from "../Defaults/index.js";

/**
 * Where sessions keep their credentials and encryption keys. Values are JSON text (Buffers already
 * encoded), so a store can put them in files, a SQL column or a Redis key as they are.
 *
 * Keys: `"creds"`, Signal keys as `"<type>-<id>"` (e.g. `"session-123.0"`) and `"whatsauto-meta"`.
 */
export interface AuthStore {
  read(sessionId: string, key: string): Promise<string | null>;
  write(sessionId: string, key: string, value: string): Promise<void>;
  /** Remove one key, or every key of the session when `key` is omitted. */
  remove(sessionId: string, key?: string): Promise<void>;
  /** Ids of the sessions that have stored credentials (used by `loadSessions`). */
  list(): Promise<string[]>;
}

type Warn = (message: string) => void;

/**
 * The default store: one folder per session (`<dir>/<sessionId>_creds/<key>.json`, the layout of
 * Baileys' `useMultiFileAuthState`, so existing sessions keep working), safe against a process that
 * dies while saving:
 *
 * - every file is written to a temporary file, flushed and renamed over the target;
 * - writes to the same file are serialized;
 * - `creds.json` keeps a `creds.json.bak` of the last good copy and falls back to it, so one bad
 *   file doesn't turn into a new identity and a new QR code.
 *
 * `dir` defaults to the credentials dir (`setCredentialsDir`, "wa_creds").
 */
export class FileAuthStore implements AuthStore {
  private locks = new Map<string, Promise<unknown>>();
  private tmpCounter = 0;
  private cleaned = new Set<string>();

  constructor(
    private readonly dir?: string,
    public onWarn: Warn = () => {}
  ) {}

  private root() {
    return path.resolve(this.dir ?? CREDENTIALS.DIR_NAME);
  }

  folder(sessionId: string) {
    return path.join(this.root(), sessionId + CREDENTIALS.PREFIX);
  }

  private file(sessionId: string, key: string) {
    return path.join(this.folder(sessionId), `${key.replace(/\//g, "__").replace(/:/g, "-")}.json`);
  }

  private locked<T>(file: string, task: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(file) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    this.locks.set(file, tail);
    tail.then(() => this.locks.get(file) === tail && this.locks.delete(file));
    return run;
  }

  /** Create the folder once and drop temporary files left by a process killed mid-write. */
  private async prepare(sessionId: string) {
    const folder = this.folder(sessionId);
    if (this.cleaned.has(folder)) return;
    const stat = await fs.promises.stat(folder).catch(() => undefined);
    if (stat && !stat.isDirectory()) {
      throw new Error(`found something that is not a directory at ${folder}, either delete it or specify a different location`);
    }
    await fs.promises.mkdir(folder, { recursive: true });
    for (const name of await fs.promises.readdir(folder).catch(() => [] as string[])) {
      if (name.endsWith(".tmp")) await fs.promises.rm(path.join(folder, name), { force: true });
    }
    this.cleaned.add(folder);
  }

  private async readText(file: string): Promise<string | null> {
    try {
      return await fs.promises.readFile(file, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.onWarn(`cannot read ${path.basename(file)}: ${(error as Error).message}`);
      }
      return null;
    }
  }

  private async atomicWrite(file: string, content: string) {
    const tmp = `${file}.${process.pid}.${++this.tmpCounter}.tmp`;
    const handle = await fs.promises.open(tmp, "w");
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true });
      throw error;
    }
  }

  async read(sessionId: string, key: string) {
    await this.prepare(sessionId);
    const file = this.file(sessionId, key);
    return this.locked(file, async () => {
      const text = await this.readText(file);
      if (key !== "creds") return text;
      if (text !== null && isJson(text)) return text;
      if (text !== null) this.onWarn("creds.json is corrupted and was ignored");
      const backup = await this.readText(`${file}.bak`);
      if (backup !== null && isJson(backup)) {
        this.onWarn("creds.json restored from creds.json.bak");
        return backup;
      }
      if (backup !== null) this.onWarn("creds.json.bak is corrupted and was ignored");
      return null;
    });
  }

  async write(sessionId: string, key: string, value: string) {
    await this.prepare(sessionId);
    const file = this.file(sessionId, key);
    return this.locked(file, async () => {
      if (key === "creds") {
        // keep the previous copy, but only when it is a good one
        const previous = await this.readText(file);
        if (previous !== null && isJson(previous)) await this.atomicWrite(`${file}.bak`, previous);
      }
      await this.atomicWrite(file, value);
    });
  }

  async remove(sessionId: string, key?: string) {
    if (key === undefined) {
      fs.rmSync(this.folder(sessionId), { recursive: true, force: true });
      this.cleaned.delete(this.folder(sessionId));
      return;
    }
    const file = this.file(sessionId, key);
    await this.locked(file, () => fs.promises.rm(file, { force: true }).catch(() => {}));
  }

  async list() {
    const root = this.root();
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.endsWith(CREDENTIALS.PREFIX))
      .map((e) => e.name.slice(0, -CREDENTIALS.PREFIX.length))
      .filter((id) => id !== "" && fs.readdirSync(path.join(root, id + CREDENTIALS.PREFIX)).length > 0);
  }
}

/** Keeps everything in memory (tests, short-lived sessions). */
export class MemoryAuthStore implements AuthStore {
  private data = new Map<string, Map<string, string>>();

  async read(sessionId: string, key: string) {
    return this.data.get(sessionId)?.get(key) ?? null;
  }
  async write(sessionId: string, key: string, value: string) {
    if (!this.data.has(sessionId)) this.data.set(sessionId, new Map());
    this.data.get(sessionId)!.set(key, value);
  }
  async remove(sessionId: string, key?: string) {
    if (key === undefined) this.data.delete(sessionId);
    else this.data.get(sessionId)?.delete(key);
  }
  async list() {
    return [...this.data.entries()].filter(([, v]) => v.size > 0).map(([id]) => id);
  }
}

function isJson(text: string) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * A Baileys auth state on top of an `AuthStore`. A value that can't be parsed is reported through
 * `onWarn` (Baileys silently treats it as missing, which breaks the encryption session and shows
 * up as "Bad MAC" / "failed to decrypt").
 */
export async function useStoreAuthState(
  store: AuthStore,
  sessionId: string,
  onWarn: Warn = () => {}
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const read = async (key: string) => {
    const text = await store.read(sessionId, key);
    if (text === null) return null;
    try {
      return JSON.parse(text, BufferJSON.reviver);
    } catch {
      onWarn(`${key} is corrupted and was ignored`);
      return null;
    }
  };
  const write = (key: string, value: unknown) => store.write(sessionId, key, JSON.stringify(value, BufferJSON.replacer));

  const creds = (await read("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks: Promise<unknown>[] = [];
          for (const category in data) {
            const entries = data[category as keyof SignalDataTypeMap] ?? {};
            for (const id in entries) {
              const value = entries[id];
              const key = `${category}-${id}`;
              tasks.push(value ? write(key, value) : store.remove(sessionId, key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write("creds", creds),
  };
}
