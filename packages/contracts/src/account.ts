/** Account deletion (App Store 5.1.1(v)).
 *
 * `deleteServer=false` wipes local data only and returns no task (allowed
 * while offline). `true` fetches a `purpose=delete` challenge, signs and
 * submits it. Server acceptance is not completion: the UI stays on the
 * two-stage progress page ("server data is being deleted…" while polling
 * `account_delete_status`, then "local data is being erased…") and only wipes
 * local data after the server reports `done`. Re-login, restore, purchase and
 * back navigation are blocked while deletion is active; there is no 7-day
 * local pending reminder. For `deleteServer=true`, if the network gate is
 * closed before the request is sent (or the request fails), the command
 * returns NETWORK without wiping local data and never silently downgrades to
 * local-only; only explicit `deleteServer=false` may wipe local data while
 * offline, keeping the key pair available for a retry otherwise.
 *
 * `taskId` is the server-side deletion task identifier and `nonce` is the
 * canonical base64url nonce (16..=32 bytes) persisted by the client before
 * submission. The first acceptance echoes the request nonce; an idempotent hit
 * on an existing active job returns that job's nonce. A server 2xx response
 * always carries `nonce`; local-only deletion leaves all fields absent.
 */

export interface AccountDeleteRequest {
  password: string;
  /** False = local wipe only, no server request and no task id. */
  deleteServer: boolean;
}

/** Local-only deletion leaves every field absent. */
export interface AccountDeleteResponse {
  taskId?: string;
  /** Server acceptance time, Unix milliseconds. */
  acceptedAt?: number;
  alreadyAccepted?: boolean;
  /**
   * Canonical base64url nonce (16..=32 bytes). Echoes the request nonce on
   * first acceptance; on `alreadyAccepted` carries the matched job's nonce.
   */
  nonce?: string;
}

/** Polling phase for `account_delete_status` (no request parameters; may be
 * called while the vault is locked — shell behavior).
 *
 * `none` = no local deletion session; `unconfirmed` is produced only by the
 * kernel when the HTTP status endpoint returns 404.
 */
export type AccountDeletePhase =
  | "none"
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "unconfirmed";

export interface AccountDeleteStatusResponse {
  phase: AccountDeletePhase;
  taskId?: string;
  /** Server acceptance time, Unix milliseconds. */
  acceptedAt?: number;
  /** Last server-side job update, Unix milliseconds. */
  updatedAt?: number;
  /** Terminal completion time, Unix milliseconds. */
  completedAt?: number;
}
