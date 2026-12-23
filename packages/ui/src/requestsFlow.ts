import type {
  CommandError,
  MessageRequest,
  ReportCategory,
  ReportSubmitRequest,
  ReportSubmitResponse,
  ReportTarget,
} from "@keel/contracts";

export type ReportErrorKind =
  | "network"
  | "invalid"
  | "rateLimited"
  | "generic";

export interface ReportErrorInfo {
  kind: ReportErrorKind;
  retryAfterMs?: number;
}

export type ReportFlowOutcome =
  | { kind: "receipt"; receipt: ReportSubmitResponse; blockFailed: boolean }
  | { kind: "error"; error: ReportErrorInfo };

function reportErrorInfo(failure: unknown): ReportErrorInfo {
  const error = failure as Partial<CommandError> | null;
  const code = error?.code;
  if (code === "NETWORK") {
    return { kind: "network" };
  }
  if (code === "RATE_LIMITED") {
    const retryAfterMs = error?.retryAfterMs;
    return typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0
      ? { kind: "rateLimited", retryAfterMs }
      : { kind: "rateLimited" };
  }
  if (code === "INVALID_INPUT") {
    return { kind: "invalid" };
  }
  return { kind: "generic" };
}

/**
 * Submits one report. A message target rejected as INVALID_INPUT falls back
 * to an address-level report without the message id or plaintext opt-in;
 * blocking, when requested, runs only after the report has been accepted.
 */
export async function submitReportFlow(input: {
  address: string;
  target: ReportTarget;
  category: ReportCategory;
  includePlaintext: boolean;
  alsoBlock: boolean;
  submit: (request: ReportSubmitRequest) => Promise<ReportSubmitResponse>;
  block?: (address: string) => Promise<void>;
  onBlocked?: (address: string) => void;
}): Promise<ReportFlowOutcome> {
  const messageTarget = "messageId" in input.target;
  let response: ReportSubmitResponse;
  try {
    response = await input.submit({
      target: input.target,
      category: input.category,
      ...(messageTarget && input.includePlaintext
        ? { includePlaintext: true }
        : {}),
    });
  } catch (failure) {
    if (
      !messageTarget ||
      (failure as Partial<CommandError> | null)?.code !== "INVALID_INPUT"
    ) {
      return { kind: "error", error: reportErrorInfo(failure) };
    }
    try {
      response = await input.submit({
        target: { peer: input.address },
        category: input.category,
      });
    } catch (fallbackFailure) {
      return { kind: "error", error: reportErrorInfo(fallbackFailure) };
    }
  }

  let blockFailed = false;
  if (input.alsoBlock && input.block) {
    try {
      await input.block(input.address);
    } catch {
      blockFailed = true;
    }
    if (!blockFailed) {
      input.onBlocked?.(input.address);
    }
  }
  return { kind: "receipt", receipt: response, blockFailed };
}

export type RequestAction = "accept" | "reject";

export type RequestBusy = { peer: string; action: RequestAction } | null;

/**
 * Runs one request action and always clears the shared busy slot once settled,
 * even when the screen stayed mounted after a successful accept.
 */
export async function runRequestAction<T>(input: {
  peer: string;
  action: RequestAction;
  isMounted: () => boolean;
  setBusy: (busy: RequestBusy) => void;
  run: () => Promise<T>;
  onSuccess: (result: T) => void;
  onFailure: () => void;
}): Promise<void> {
  input.setBusy({ peer: input.peer, action: input.action });
  try {
    const result = await input.run();
    if (input.isMounted()) {
      input.onSuccess(result);
    }
  } catch {
    if (input.isMounted()) {
      input.onFailure();
    }
  } finally {
    if (input.isMounted()) {
      input.setBusy(null);
    }
  }
}

/** Removes a peer's request card and reports whether any cards remain. */
export function removeRequestByPeer(
  requests: readonly MessageRequest[],
  peer: string,
): { requests: MessageRequest[]; phase: "ready" | "empty" } {
  const next = requests.filter((request) => request.peer !== peer);
  return { requests: next, phase: next.length > 0 ? "ready" : "empty" };
}

export function isBlockedAddress(
  blocks: readonly { address: string }[],
  address: string,
): boolean {
  const target = address.toLowerCase();
  return blocks.some((block) => block.address.toLowerCase() === target);
}
