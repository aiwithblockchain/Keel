/**
 * Chat address validation (E3).
 *
 * The command answers a question, so a malformed address is an ordinary
 * answer (`valid: false`), never a command error. `canonical` is the kernel's
 * normalized form (lowercase bech32m); display casing belongs to the UI
 * (`displayAddress()`).
 */
export interface AddressValidateRequest {
  address: string;
}

export interface AddressValidateResponse {
  valid: boolean;
  canonical: string | null;
}
