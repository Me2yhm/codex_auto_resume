import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import type { Memento } from "vscode";
import { readRecoveryState, validateRecoveryState, type RecoveryState } from "./recoveryState";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

export class RecoveryStateConflict extends Error {}
export interface SharedRecoverySnapshot {
  revision: string;
  migrationDigest: string;
  state: RecoveryState;
  persisted: boolean;
}
// Session and sequence compact ordinary release fences into one
// monotonic watermark per process/workspace; the token is per acquisition.
const WRITER_SESSION = randomUUID();
let writerSequence = 0;
interface LockOwner { pid: number; token: string; session: string; sequence: number }

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

/** Windows can report ENOENT underneath a regular file. Do not interpret
 * invalid ancestors as an absent state or lock. Never follow state symlinks. */
function entry(filename: string): fs.Stats | undefined {
  try { return fs.lstatSync(filename); }
  catch (error) {
    if (code(error) !== "ENOENT") throw error;
    const parent = path.dirname(filename);
    if (parent === filename) throw error;
    const ancestor = entry(parent);
    if (ancestor && !ancestor.isDirectory() && !ancestor.isSymbolicLink()) {
      throw new Error("Invalid recovery storage ancestor");
    }
    if (ancestor?.isSymbolicLink() && !fs.statSync(parent).isDirectory()) {
      throw new Error("Invalid recovery storage ancestor");
    }
    return undefined;
  }
}

function digest(state: RecoveryState): string {
  return createHash("sha256").update(JSON.stringify(state, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  })).digest("hex");
}

function writeNewFile(filename: string, content: string): void {
  const fd = fs.openSync(filename, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return code(error) !== "ESRCH"; }
}

function isContention(error: unknown): boolean {
  return ["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(code(error) ?? "");
}

function isSharingViolation(error: unknown): boolean {
  return ["EPERM", "EACCES", "EBUSY"].includes(code(error) ?? "");
}

const RELEASE_SLEEP = new Int32Array(new SharedArrayBuffer(4));

/**
 * Workspace-local authoritative snapshot; independent extension hosts with
 * the same VS Code storageUri share this store. All writers perform a
 * revision CAS under a short process-owned filesystem lock. No lock is
 * held during Codex RPCs or a user dialog.
 */
export class SharedRecoveryStore {
  private readonly dataDir: string;
  private readonly lockDir: string;
  private sawCommitted = false;
  private checkedMigration = false;

  constructor(private readonly directory: string, private readonly legacy: Pick<Memento, "get">) {
    this.dataDir = path.join(directory, "data");
    this.lockDir = path.join(directory, "writer.lock");
  }

  read(): SharedRecoverySnapshot {
    const dir = entry(this.dataDir);
    if (!dir) {
      if (this.sawCommitted) throw new Error("Committed recovery storage disappeared");
      const state = readRecoveryState(this.legacy);
      const migrationDigest = digest(state);
      return { revision: "legacy:" + migrationDigest, migrationDigest, state, persisted: false };
    }
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("Invalid recovery data directory");
    const filename = path.join(this.dataDir, "state.json");
    const stat = entry(filename);
    if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error("Committed recovery snapshot is missing or invalid");
    const record: unknown = JSON.parse(fs.readFileSync(filename, "utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid shared recovery snapshot");
    const row = record as Record<string, unknown>;
    if (row.schemaVersion !== 1 || typeof row.revision !== "string" || !UUID.test(row.revision) ||
        typeof row.migrationDigest !== "string" || !HASH.test(row.migrationDigest)) throw new Error("Invalid shared recovery snapshot");
    const state = validateRecoveryState(row.state);
    if (!this.checkedMigration) {
      const legacy = readRecoveryState(this.legacy);
      if ((legacy.armed || legacy.pending || legacy.backlog.length) && digest(legacy) !== row.migrationDigest) {
        throw new Error("Conflicting legacy recovery cache; preserved for manual inspection");
      }
      this.checkedMigration = true;
    }
    this.sawCommitted = true;
    return { revision: row.revision, migrationDigest: row.migrationDigest, state, persisted: true };
  }

  commit(expectedRevision: string, value: RecoveryState): SharedRecoverySnapshot {
    const next = validateRecoveryState(value);
    return this.withWriter(() => {
      const current = this.read();
      if (current.revision !== expectedRevision) throw new RecoveryStateConflict("Recovery state revision changed");
      if (current.persisted && digest(current.state) === digest(next)) return current;
      const revision = randomUUID();
      const serialized = JSON.stringify({ schemaVersion: 1, revision, migrationDigest: current.migrationDigest, state: next });
      if (current.persisted) {
        const temporary = path.join(this.dataDir, ".state-" + revision + ".tmp");
        try {
          writeNewFile(temporary, serialized);
          try { fs.renameSync(temporary, path.join(this.dataDir, "state.json")); }
          catch (error) {
            if (isContention(error)) throw new RecoveryStateConflict("Recovery snapshot replacement temporarily unavailable");
            throw error;
          }
        } finally { fs.rmSync(temporary, { force: true }); }
      } else {
        // Initialize the data directory and its first snapshot atomically.
        // A committed data directory without state.json is never a signal
        // to resurrect legacy Memento records.
        const temporary = path.join(this.directory, "initial-" + revision);
        fs.mkdirSync(temporary, { mode: 0o700 });
        try {
          writeNewFile(path.join(temporary, "state.json"), serialized);
          fs.renameSync(temporary, this.dataDir);
        } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
      }
      this.sawCommitted = true;
      this.checkedMigration = true;
      return { revision, migrationDigest: current.migrationDigest, state: next, persisted: true };
    });
  }

  private readOwner(): LockOwner {
    const stat = entry(this.lockDir);
    if (!stat) throw new RecoveryStateConflict("Recovery writer released its lock");
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid recovery writer lock");
    let owner: LockOwner;
    try { owner = JSON.parse(fs.readFileSync(path.join(this.lockDir, "owner.json"), "utf8")); }
    catch (error) {
      // The canonical directory may have been released and replaced between
      // lstat and read. Never infer a free lock from this observation.
      if (code(error) === "ENOENT" || isSharingViolation(error)) {
        throw new RecoveryStateConflict("Recovery writer owner temporarily unavailable");
      }
      throw error;
    }
    if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0 ||
        typeof owner.token !== "string" || !UUID.test(owner.token) ||
        typeof owner.session !== "string" || !UUID.test(owner.session) ||
        !Number.isSafeInteger(owner.sequence) || owner.sequence <= 0) throw new Error("Invalid recovery writer owner");
    return owner;
  }

  private releaseWatermark(session: string): number {
    const filename = path.join(this.directory, "released-" + session + ".json");
    const stat = entry(filename);
    if (!stat) return 0;
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid recovery release watermark");
    const row = JSON.parse(fs.readFileSync(filename, "utf8"));
    if (!row || row.session !== session || !Number.isSafeInteger(row.sequence) || row.sequence <= 0) {
      throw new Error("Invalid recovery release watermark");
    }
    return row.sequence;
  }

  /** Normal release and dead-owner retirement share the same destination.
   * Compact only after a durable release watermark is published. A contender
   * checks that watermark AFTER proving the old PID dead. If the owner died
   * mid-compaction, the nonempty destination still fences delayed contenders. */
  private releaseWriter(owner: LockOwner): void {
    const retired = path.join(this.directory, "retired-" + owner.token);
    // On Windows a contender briefly reading owner.json can block renaming
    // the directory. The snapshot might already be committed, so do not
    // report a normal CAS conflict or delete the canonical lock. Retry only
    // sharing violations, checking ownership each time, with bounded wait.
    for (let attempt = 0; ; attempt++) {
      try {
        if (this.readOwner().token !== owner.token) throw new Error("Recovery writer ownership changed");
        fs.renameSync(this.lockDir, retired);
        break;
      } catch (error) {
        const retryable = isSharingViolation(error) || error instanceof RecoveryStateConflict;
        if (!retryable) throw error;
        if (attempt >= 7) throw new Error("Recovery writer release could not be verified; snapshot may already be committed and lock is preserved", { cause: error });
        Atomics.wait(RELEASE_SLEEP, 0, 0, Math.min(5 * (attempt + 1), 25));
      }
    }
    const filename = path.join(this.directory, "released-" + owner.session + ".json");
    const temporary = path.join(this.directory, ".released-" + owner.token + ".tmp");
    try {
      const sequence = Math.max(this.releaseWatermark(owner.session), owner.sequence);
      writeNewFile(temporary, JSON.stringify({ session: owner.session, sequence }));
      fs.renameSync(temporary, filename);
      fs.rmSync(retired, { recursive: true, force: true });
    } catch {
      // Optional compaction failed. The retirement fence or published
      // watermark still protects the already-committed state transaction.
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* metadata-only staging file */ }
    }
  }

  private withWriter<T>(operation: () => T): T {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const root = entry(this.directory);
    if (!root?.isDirectory() || root.isSymbolicLink()) throw new Error("Invalid recovery store directory");
    const token = randomUUID();
    const owner: LockOwner = { pid: process.pid, token, session: WRITER_SESSION, sequence: ++writerSequence };
    if (!Number.isSafeInteger(owner.sequence)) throw new Error("Recovery writer sequence exhausted");
    const candidate = path.join(this.directory, "claim-" + token);
    fs.mkdirSync(candidate, { mode: 0o700 });
    let acquired = false;
    try {
      writeNewFile(path.join(candidate, "owner.json"), JSON.stringify(owner));
      for (let attempt = 0; attempt < 3; attempt++) {
        if (entry(this.lockDir)) {
          const owner = this.readOwner();
          if (alive(owner.pid)) throw new RecoveryStateConflict("Another recovery writer owns the workspace");
          // The dead owner could have released normally before exiting.
          if (this.releaseWatermark(owner.session) >= owner.sequence) {
            throw new RecoveryStateConflict("Recovery writer already released");
          }
          // Never compact a dead-owner retirement destination.
          const retired = path.join(this.directory, "retired-" + owner.token);
          if (entry(retired)) throw new RecoveryStateConflict("Recovery writer retirement changed");
          try { fs.renameSync(this.lockDir, retired); }
          catch (error) {
            if (isContention(error)) throw new RecoveryStateConflict("Recovery writer retirement contended");
            throw error;
          }
          continue;
        }
        // Both acquisition and release rename a populated directory. The
        // canonical lock is never exposed as an empty directory.
        try { fs.renameSync(candidate, this.lockDir); acquired = true; break; }
        catch (error) {
          if (isContention(error)) throw new RecoveryStateConflict("Recovery writer acquisition contended");
          throw error;
        }
      }
      if (!acquired) throw new RecoveryStateConflict("Recovery writer acquisition contended");
      // A previous dead writer may have left a private staging snapshot.
      // Only remove names generated by this store, while holding the lock.
      for (const name of fs.readdirSync(this.directory)) {
        if (name.startsWith("initial-") && UUID.test(name.slice(8))) {
          fs.rmSync(path.join(this.directory, name), { recursive: true, force: true });
        }
      }
      if (entry(this.dataDir)?.isDirectory()) {
        for (const name of fs.readdirSync(this.dataDir)) {
          if (name.startsWith(".state-") && name.endsWith(".tmp") && UUID.test(name.slice(7, -4))) {
            fs.rmSync(path.join(this.dataDir, name), { force: true });
          }
        }
      }
      return operation();
    } finally {
      if (acquired) this.releaseWriter(owner);
      else fs.rmSync(candidate, { recursive: true, force: true });
    }
  }
}
