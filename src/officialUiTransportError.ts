/** This error may be emitted ONLY before calling the turn-start transport.
 * Do not wrap a startTurn exception in this type, even if the socket closes. */
export class OfficialUiPreSendUnavailable extends Error {
  constructor(readonly stage: "protocol" | "surface" | "owner_discovery") {
    super(`Official Codex UI transport unavailable before submission (${stage}); no Turn was submitted. Run Inspect IPC Owners (Read-Only).`);
    this.name = "OfficialUiPreSendUnavailable";
  }
}
