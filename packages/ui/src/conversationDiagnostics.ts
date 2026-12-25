export type ConversationDiagnosticEvent =
  | "mount"
  | "unmount"
  | "run_once_start"
  | "run_once_done"
  | "run_once_error"
  | "render";

export type ConversationDiagnosticVisibility =
  | "visible"
  | "hidden"
  | "prerender";

export interface ConversationDiagnosticInput {
  rawCount?: number;
  dedupedCount?: number;
  shownCount?: number;
  rowCount?: number;
  uniqueKeyCount?: number;
  visibility?: string;
}

const KNOWN_EVENTS: ReadonlySet<string> = new Set<ConversationDiagnosticEvent>([
  "mount",
  "unmount",
  "run_once_start",
  "run_once_done",
  "run_once_error",
  "render",
]);

const COUNT_FIELDS = [
  "rawCount",
  "dedupedCount",
  "shownCount",
  "rowCount",
  "uniqueKeyCount",
] as const;

export function conversationVisibility(
  state: string | undefined = typeof document === "undefined"
    ? undefined
    : document.visibilityState,
): ConversationDiagnosticVisibility {
  if (state === "visible" || state === "hidden") {
    return state;
  }
  return "prerender";
}

/** Counts, time and visibility only; addresses, titles and bodies never enter. */
export function conversationDiagnosticLine(
  event: ConversationDiagnosticEvent,
  input: ConversationDiagnosticInput,
  nowMs: number = Date.now(),
): string {
  const parts = [
    "[keel] chats diag",
    `event=${KNOWN_EVENTS.has(event) ? event : "unknown"}`,
    `at=${Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0}`,
  ];
  for (const field of COUNT_FIELDS) {
    const value = input[field];
    if (typeof value === "number" && Number.isFinite(value)) {
      parts.push(`${field}=${Math.max(0, Math.trunc(value))}`);
    }
  }
  parts.push(`visibility=${conversationVisibility(input.visibility)}`);
  return parts.join(" ");
}

export function logConversationDiagnostic(
  event: ConversationDiagnosticEvent,
  input: ConversationDiagnosticInput,
): void {
  try {
    console.log(conversationDiagnosticLine(event, input));
  } catch {
    // Logging must never affect the conversation list.
  }
}
