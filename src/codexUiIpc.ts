import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

interface IpcResponse {
  type: "response";
  requestId: string;
  resultType: "success" | "error";
  method?: string;
  handledByClientId?: string;
  result?: unknown;
  error?: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: IpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CodexUiIpcVersions {
  ownerDiscovery: number;
  startTurn: number;
  /** True only for the inspected official bundle whose UI IPC v2 attachment shape was verified. */
  supportsPastedTextAttachments?: boolean;
}

export interface CodexUiPastedTextAttachment {
  label: string;
  path: string;
  fsPath: string;
  isPastedText: true;
}

export interface CodexTurnStartOverrides {
  model?: string;
  effort?: string;
  attachments?: CodexUiPastedTextAttachment[];
}

export class CodexUiIpcRequestError extends Error {
  constructor(
    readonly code: string,
    readonly method: string,
  ) {
    super(`Codex UI IPC ${method} failed: ${code}`);
    this.name = "CodexUiIpcRequestError";
  }
}

const INITIALIZING_CLIENT_ID = "initializing-client";
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;

export function readCodexUiIpcVersions(output: vscode.OutputChannel): CodexUiIpcVersions {
  const extension = vscode.extensions.getExtension("openai.chatgpt");
  if (!extension) throw new Error("Official openai.chatgpt extension is not installed.");

  const packageJson = extension.packageJSON as { main?: string; version?: string };
  if (!packageJson.main) throw new Error("Official openai.chatgpt extension has no main bundle entry.");

  const mainPath = path.resolve(extension.extensionPath, packageJson.main);
  const source = fs.readFileSync(mainPath, "utf8");

  const ownerDiscovery = extractMethodVersion(source, "thread-owner-discovery");
  const startTurn = extractMethodVersion(source, "thread-follower-start-turn");

  const supportsPastedTextAttachments =
    packageJson.version === "26.1007.21434" && startTurn === 2;
  output.appendLine(
    `[ui-ipc] openai.chatgpt ${packageJson.version ?? "unknown"}; thread-owner-discovery=v${ownerDiscovery}; thread-follower-start-turn=v${startTurn}; pasted-TXT-context=${supportsPastedTextAttachments ? "verified-for-this-version" : "unsupported-or-unverified"}`,
  );
  return { ownerDiscovery, startTurn, supportsPastedTextAttachments };
}

function extractMethodVersion(source: string, method: string): number {
  const escaped = method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expression = new RegExp(`["']${escaped}["']\\s*:\\s*(\\d+)`, "g");
  const versions = new Set<number>();
  for (const match of source.matchAll(expression)) {
    versions.add(Number(match[1]));
  }
  if (versions.size === 0) {
    throw new Error(`Could not discover Codex UI IPC version for ${method} from the installed extension bundle.`);
  }
  if (versions.size > 1) {
    throw new Error(`Ambiguous Codex UI IPC versions for ${method}: ${[...versions].join(", ")}`);
  }
  const version = [...versions][0];
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid Codex UI IPC method version.");
  return version;
}

export function resolveCodexUiIpcSocketPath(): string {
  if (process.platform === "win32") return "\\\\.\\pipe\\codex-ipc";
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "ipc", "ipc.sock");
}

export class CodexUiIpcClient implements vscode.Disposable {
  private socket?: net.Socket;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private clientId = INITIALIZING_CLIENT_ID;
  private connectAttempted = false;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    private readonly output: Pick<vscode.OutputChannel, "appendLine">,
    private readonly socketPath = resolveCodexUiIpcSocketPath(),
    private readonly readOnly = false,
  ) {}

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    // An IPC client represents exactly one initialized connection. In
    // particular, a known owner from a closed connection must never be
    // reused after implicitly reconnecting on a different router.
    if (this.connectAttempted) {
      throw new Error("Codex UI IPC connection was already closed.");
    }
    this.connectAttempted = true;

    this.output.appendLine(`[ui-ipc] connecting to ${this.socketPath}`);
    const socket = net.createConnection(this.socketPath);
    this.socket = socket;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", (error) => this.onSocketError(error));
    socket.on("close", () => this.onSocketClose());

    await new Promise<void>((resolve, reject) => {
      const onConnect = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("Codex UI IPC closed before connection."));
      };
      const timeout = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new Error("Codex UI IPC connection timed out."));
      }, DEFAULT_TIMEOUT_MS);
      const cleanup = (): void => {
        if (timeout) clearTimeout(timeout);
        socket.off("connect", onConnect);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("close", onClose);
    });

    const initialized = await this.request(
      "initialize",
      0,
      { clientType: "codex-auto-resume" },
      undefined,
      DEFAULT_TIMEOUT_MS,
    );
    const result = asRecord(initialized.result);
    const assigned = typeof result?.clientId === "string" ? result.clientId : undefined;
    if (!assigned || assigned.length > 256 || !assigned.trim() || assigned === INITIALIZING_CLIENT_ID) {
      throw new Error("Codex UI IPC initialize response did not include a valid clientId.");
    }
    this.clientId = assigned;
    this.output.appendLine(`[ui-ipc] initialized as ${assigned}`);
  }

  async discoverOwner(threadId: string, version: number): Promise<string | undefined> {
    await this.connect();
    try {
      const response = await this.request(
        "thread-owner-discovery",
        version,
        { hostId: "local", conversationId: threadId },
      );
      const owner = response.handledByClientId;
      // A success response without an independent handler is malformed,
      // NOT the definitive no-client-found response. This distinction is
      // particularly important for the dedicated Primer writer fallback.
      if (typeof owner !== "string" || !owner.trim() || owner.length > 256 ||
          owner === this.clientId || owner === INITIALIZING_CLIENT_ID) {
        throw new Error("Codex UI IPC owner response did not contain a valid independent owner.");
      }
      if (owner) this.output.appendLine(`[ui-ipc] owner for ${threadId}: ${owner}`);
      return owner;
    } catch (error) {
      if (error instanceof CodexUiIpcRequestError && error.code === "no-client-found") {
        this.output.appendLine(`[ui-ipc] no active IPC owner found for ${threadId}`);
        return undefined;
      }
      throw error;
    }
  }

  async startTurn(
    threadId: string,
    prompt: string,
    versions: CodexUiIpcVersions,
    knownOwnerClientId?: string,
    overrides: CodexTurnStartOverrides = {},
  ): Promise<void> {
    if (this.readOnly) throw new Error("Turn submission is disabled on a read-only Codex UI IPC connection.");
    const attachments = overrides.attachments ?? [];
    if (attachments.length > 0) {
      if (versions.supportsPastedTextAttachments !== true) {
        throw new CodexUiIpcRequestError("pasted-text-attachments-unsupported", "thread-follower-start-turn");
      }
      for (const attachment of attachments) {
        if (!attachment.label.trim() || !path.isAbsolute(attachment.path) ||
            attachment.fsPath !== attachment.path || !/\.txt$/i.test(attachment.path) ||
            attachment.isPastedText !== true) {
          throw new CodexUiIpcRequestError("invalid-pasted-text-attachment", "thread-follower-start-turn");
        }
      }
    }
    await this.connect();

    const ownerClientId = knownOwnerClientId ?? await this.discoverOwner(threadId, versions.ownerDiscovery);
    if (!ownerClientId) {
      throw new CodexUiIpcRequestError("no-client-found", "thread-owner-discovery");
    }

    await this.request(
      "thread-follower-start-turn",
      versions.startTurn,
      {
        conversationId: threadId,
        turnStart: {
          request: {
            threadId,
            clientUserMessageId: crypto.randomUUID(),
            input: [{ type: "text", text: prompt, text_elements: [] }],
            ...(overrides.model ? { model: overrides.model } : {}),
            ...(overrides.effort ? { effort: overrides.effort } : {}),
          },
          context: {
            inheritThreadSettings: true,
            ...(attachments.length > 0 ? { attachments } : {}),
          },
        },
      },
      ownerClientId,
      10_000,
    );
    this.output.appendLine(`[ui-ipc] thread-follower-start-turn accepted for ${threadId}`);
  }

  dispose(): void {
    const socket = this.socket;
    this.socket = undefined;
    if (socket && !socket.destroyed) socket.destroy();
    this.rejectAll(new Error("Codex UI IPC client disposed."));
  }

  private request(
    method: string,
    version: number,
    params: unknown,
    targetClientId?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<IpcResponse> {
    if (this.readOnly && !["initialize", "thread-owner-discovery"].includes(method)) {
      throw new Error("Unsupported request on a read-only Codex UI IPC connection.");
    }
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("Codex UI IPC socket is not connected.");

    const requestId = crypto.randomUUID();
    const frame: Record<string, unknown> = {
      type: "request",
      requestId,
      sourceClientId: this.clientId,
      version,
      method,
      params,
      timeoutMs,
    };
    if (targetClientId) frame.targetClientId = targetClientId;

    return new Promise<IpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Codex UI IPC request timed out: ${method}`));
      }, timeoutMs + 250);
      this.pending.set(requestId, { method, resolve, reject, timer });

      try {
        socket.write(encodeFrame(frame));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error as Error);
      }
    });
  }

  private onData(chunk: Buffer<ArrayBufferLike>): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length <= 0 || length > (this.readOnly ? 1024 * 1024 : MAX_FRAME_BYTES)) {
        this.onSocketError(new Error(`Invalid Codex UI IPC frame length: ${length}`));
        return;
      }
      if (this.buffer.length < 4 + length) return;

      const payload = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);

      let message: unknown;
      try {
        message = JSON.parse(payload);
      } catch (error) {
        this.onSocketError(new Error(`Invalid Codex UI IPC JSON: ${(error as Error).message}`));
        return;
      }
      this.onMessage(message);
    }
  }

  private onMessage(message: unknown): void {
    const record = asRecord(message);
    if (!record) return;

    if (record.type === "client-discovery-request" && typeof record.requestId === "string") {
      this.socket?.write(
        encodeFrame({
          type: "client-discovery-response",
          requestId: record.requestId,
          response: { canHandle: false },
        }),
      );
      return;
    }

    if (record.type !== "response" || typeof record.requestId !== "string") return;
    const pending = this.pending.get(record.requestId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(record.requestId);
    const response = record as unknown as IpcResponse;
    if (!["success", "error"].includes(response.resultType) ||
        (response.method !== undefined && response.method !== pending.method)) {
      pending.reject(new Error("Invalid Codex UI IPC response for request."));
      return;
    }
    if (response.resultType === "error") {
      pending.reject(new CodexUiIpcRequestError(response.error ?? "unknown-error", response.method ?? "request"));
      return;
    }
    pending.resolve(response);
  }

  private onSocketError(error: Error): void {
    this.output.appendLine(`[ui-ipc] socket error: ${error.message}`);
    this.rejectAll(error);
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }

  private onSocketClose(): void {
    this.output.appendLine("[ui-ipc] socket closed");
    this.rejectAll(new Error("Codex UI IPC socket closed."));
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length <= 0 || payload.length > MAX_FRAME_BYTES) {
    throw new Error(`Codex UI IPC payload is invalid (${payload.length} bytes).`);
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export const OWNER_PROBE_MAX_TARGETS = 6;
const CONVERSATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OwnerProbeStatus = "owner_found" | "no_owner" | "unavailable" | "not_queried";
export interface OwnerProbeRow {
  status: OwnerProbeStatus;
  ownerFingerprint?: string;
}
export interface OwnerProbeResult {
  status: "ready" | "official_missing" | "protocol_unavailable" | "no_targets" | "invalid_targets" | "transport_unavailable";
  ownerDiscoveryVersion?: number;
  rows: OwnerProbeRow[];
}

/** Read-only diagnostics do not require a known start-turn protocol or
 * surface the official UI. They never return or log raw client IDs,
 * conversation IDs, transport paths or upstream error messages. */
export async function probeCodexUiOwners(
  threadIds: readonly string[],
  socketPath?: string,
): Promise<OwnerProbeResult> {
  const unqueried = (): OwnerProbeRow[] => threadIds.map(() => ({ status: "not_queried" }));
  if (threadIds.length > OWNER_PROBE_MAX_TARGETS ||
      threadIds.some(id => !CONVERSATION_UUID.test(id)) ||
      new Set(threadIds.map(id => id.toLowerCase())).size !== threadIds.length) {
    return { status: "invalid_targets", rows: [] };
  }
  const extension = vscode.extensions?.getExtension("openai.chatgpt");
  if (!extension) return { status: "official_missing", rows: unqueried() };
  let version: number;
  try {
    const main = extension.packageJSON?.main;
    if (typeof main !== "string" || !main) throw new Error("Missing official bundle");
    version = extractMethodVersion(fs.readFileSync(path.resolve(extension.extensionPath, main), "utf8"),
      "thread-owner-discovery");
    if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid owner protocol version");
  } catch {
    return { status: "protocol_unavailable", rows: unqueried() };
  }

  // A blank request without any editor is also a useful offline protocol
  // compatibility check. Never open a socket unless there is an exact target.
  if (!threadIds.length) return { status: "no_targets", ownerDiscoveryVersion: version, rows: [] };

  const rows: OwnerProbeRow[] = unqueried();
  // Intentionally discard even the normal IPC client's diagnostic logs.
  const ipc = new CodexUiIpcClient({ appendLine() {} }, socketPath, true);
  try {
    await ipc.connect();
    for (let i = 0; i < threadIds.length; i++) {
      try {
        const owner = await ipc.discoverOwner(threadIds[i], version);
        rows[i] = owner === undefined ? { status: "no_owner" } : {
          status: "owner_found",
          ownerFingerprint: crypto.createHash("sha256").update("codex-ipc-owner\\0" + owner).digest("hex").slice(0, 24),
        };
      } catch {
        rows[i] = { status: "unavailable" };
        // A protocol/transport failure is not a negative ownership result.
        // Stop rather than reconnecting or repeating queries on a bad peer.
        return { status: "transport_unavailable", ownerDiscoveryVersion: version, rows };
      }
    }
    return { status: "ready", ownerDiscoveryVersion: version, rows };
  } catch {
    return { status: "transport_unavailable", ownerDiscoveryVersion: version, rows };
  } finally {
    ipc.dispose();
  }
}
