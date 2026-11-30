import * as vscode from "vscode";
import { OfficialUiPreSendUnavailable } from "./officialUiTransportError";
import {
  CodexTurnStartOverrides,
  CodexUiIpcClient,
  CodexUiIpcRequestError,
  readCodexUiIpcVersions,
} from "./codexUiIpc";

/** Read protocol metadata before surfacing or opening a connection. */
function requireVersions(output: vscode.OutputChannel): ReturnType<typeof readCodexUiIpcVersions> {
  try {
    return readCodexUiIpcVersions(output);
  } catch {
    throw new OfficialUiPreSendUnavailable("protocol");
  }
}

export async function sendTurnThroughOfficialCodexUi(
  threadId: string,
  prompt: string,
  output: vscode.OutputChannel,
  logPrefix: string,
  overrides: CodexTurnStartOverrides = {},
  beforeStartTurn?: () => Promise<void>,
): Promise<boolean> {
  const versions = requireVersions(output);
  assertAttachmentProtocol(versions, overrides);
  try {
    await surfaceOfficialCodexThread(threadId, output, logPrefix);
  } catch {
    throw new OfficialUiPreSendUnavailable("surface");
  }

  const ipc = new CodexUiIpcClient(output);
  try {
    let ownerClientId: string | undefined;
    try {
      await ipc.connect();
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        ownerClientId = await ipc.discoverOwner(threadId, versions.ownerDiscovery);
        output.appendLine(`[${logPrefix}] owner discovery ${attempt}/5: ${ownerClientId ?? "<none>"}`);
        if (ownerClientId) break;
        await delay(1_000);
      }
    } catch {
      throw new OfficialUiPreSendUnavailable("owner_discovery");
    }
    if (!ownerClientId) return false;
    await beforeStartTurn?.();
    // This is the dispatch boundary. Do NOT convert errors at or after it
    // into known-unsent failures.
    await ipc.startTurn(threadId, prompt, versions, ownerClientId, overrides);
    return true;
  } finally {
    ipc.dispose();
  }
}

export async function trySendTurnThroughExistingOfficialOwner(
  threadId: string,
  prompt: string,
  output: vscode.OutputChannel,
  logPrefix: string,
  overrides: CodexTurnStartOverrides = {},
  beforeStartTurn?: () => Promise<void>,
): Promise<boolean> {
  const versions = requireVersions(output);
  assertAttachmentProtocol(versions, overrides);
  const ipc = new CodexUiIpcClient(output);
  try {
    let ownerClientId: string | undefined;
    try {
      await ipc.connect();
      ownerClientId = await ipc.discoverOwner(threadId, versions.ownerDiscovery);
    } catch {
      throw new OfficialUiPreSendUnavailable("owner_discovery");
    }
    output.appendLine(`[${logPrefix}] silent owner discovery: ${ownerClientId ?? "<none>"}`);
    if (!ownerClientId) return false;
    await beforeStartTurn?.();
    await ipc.startTurn(threadId, prompt, versions, ownerClientId, overrides);
    return true;
  } finally {
    ipc.dispose();
  }
}

function assertAttachmentProtocol(
  versions: ReturnType<typeof readCodexUiIpcVersions>,
  overrides: CodexTurnStartOverrides,
): void {
  if (overrides.attachments?.length && versions.supportsPastedTextAttachments !== true) {
    throw new CodexUiIpcRequestError("pasted-text-attachments-unsupported", "thread-follower-start-turn");
  }
}

export async function surfaceOfficialCodexThread(
  threadId: string,
  output: vscode.OutputChannel,
  logPrefix: string,
): Promise<void> {
  output.appendLine(`[${logPrefix}] surfacing official Codex thread ${threadId}`);

  try {
    await vscode.commands.executeCommand("chatgpt.openSidebar", { threadId });
  } catch (error) {
    output.appendLine(
      `[${logPrefix}] chatgpt.openSidebar(threadId) failed: ${(error as Error).message}; falling back to plain openSidebar`,
    );
    await vscode.commands.executeCommand("chatgpt.openSidebar");
  }

  try {
    const route = vscode.Uri.file(`/local/${threadId}`).with({
      scheme: "openai-codex",
      authority: "route",
    });
    await vscode.commands.executeCommand("vscode.openWith", route, "chatgpt.conversationEditor");
    output.appendLine(`[${logPrefix}] mounted target thread through chatgpt.conversationEditor`);
  } catch (error) {
    output.appendLine(
      `[${logPrefix}] exact-thread custom editor mount unavailable: ${(error as Error).message}; continuing with sidebar owner discovery`,
    );
  }

  await delay(1_500);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
