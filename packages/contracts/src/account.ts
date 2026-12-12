/** Account deletion (App Store 5.1.1(v)).
 *
 * `deleteServer=false` wipes local data only and returns no task. `true`
 * fetches a `purpose=delete` challenge, signs and submits it, and wipes local
 * data only after the server accepts. If the network gate is already closed
 * the request is never sent and only local data is wiped; a request that was
 * sent and then failed reports NETWORK without wiping, keeping the key pair
 * available for a retry.
 *
 * `taskId` is the server-side deletion task identifier. It is a receipt only:
 * the client never displays it and never polls task status.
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
}
