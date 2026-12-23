/**
 * Refusals a steward sees instead of an org act that would be wrong: a KEL
 * fork, an issuance from the wrong identity, or a registry this agent cannot
 * issue into. `userMessage` is shown as-is; `message` carries the detail.
 */
export class StewardRefusal extends Error {
  constructor(message: string, readonly userMessage: string) {
    super(message);
    this.name = new.target.name;
  }
}
export class GroupBehind extends StewardRefusal {
  constructor(detail: string) {
    super(`group KEL behind the witnesses: ${detail}`, "Your copy of the community's history is behind — try again in a moment.");
  }
}
export class GroupDiverged extends StewardRefusal {
  constructor(detail: string) {
    super(`group KEL ahead of every witness: ${detail}`, "Your copy of the community's history has events the community's witnesses don't — contact the other stewards before acting.");
  }
}
export class NotJoined extends StewardRefusal {
  constructor(detail: string) {
    super(`not joined to the org group: ${detail}`, "You're still being set up as a steward — finish joining before approving.");
  }
}
export class RegistryNotAdopted extends StewardRefusal {
  constructor(detail: string) {
    super(`org registry not adopted: ${detail}`, "Your wallet can't issue into the community's registry yet — try again in a moment.");
  }
}
export class ReplayFailed extends StewardRefusal {
  constructor(detail: string) {
    super(`replay failed: ${detail}`, "A change another steward made couldn't be applied to your wallet yet.");
  }
}

/**
 * Our member key is not (yet) one of the group's current signing keys — e.g.
 * the promoter rotated its personal AID and the group rotation has not landed.
 * Retryable and quiet: nothing is posted, the act stays pending.
 */
export class NotSignerYet extends StewardRefusal {
  constructor(detail: string) {
    super(`not a current group signer: ${detail}`, "Waiting for the community's key rotation to finish.");
  }
}

/**
 * A pending rotation the steward chose to cancel (idss ADR 0311 d.13, #872):
 * the promotion was aborted during the between-rounds wait, before round 2
 * committed. Not a failure — the group is simply left at its pre-round-2 key
 * state. Callers catch this to report "cancelled" rather than an error.
 */
export class RotationCancelled extends Error {
  constructor(detail = 'promotion cancelled before it completed') {
    super(detail);
    this.name = new.target.name;
  }
}

/**
 * The steward door refused the signed act (idss ADR 0311 d.8). The gateway
 * verifies the signature against the community group AID's CURRENT signing keys,
 * so the most common honest refusal is a proof signed by a rotated-out signer —
 * a former steward whose key is no longer in the group's key state. `message` is
 * the gateway's own `{code, message}` sentence, shown to the steward verbatim so
 * they learn WHY (acceptance: a refused proof is surfaced, never swallowed).
 */
export class DoorRefused extends StewardRefusal {
  constructor(
    readonly status: number,
    readonly code: string,
    gatewayMessage: string,
  ) {
    super(`steward door refused (HTTP ${status}, ${code}): ${gatewayMessage}`, gatewayMessage);
  }
}

/**
 * The steward door never answered — the challenge was not minted, the act POST
 * threw (network down, DNS, CORS, abort), or the descriptor names no steward API
 * url. Nothing was written; the act is retryable. Kept distinct from a refusal
 * so a transient network blip is never mistaken for the gateway rejecting the
 * steward.
 */
export class DoorUnreachable extends StewardRefusal {
  constructor(detail: string) {
    super(
      `steward door unreachable: ${detail}`,
      "Couldn't reach the community's steward service — try again in a moment.",
    );
  }
}

/** What to show a user for a failed steward act: a refusal's plain words, else the error text. */
export function userFacingMessage(err: unknown): string {
  if (err instanceof StewardRefusal) return err.userMessage;
  return err instanceof Error ? err.message : String(err);
}
