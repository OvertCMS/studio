/** Security keys and passkeys (WebAuthn) in the browser: base64url, and asking a key to sign. */
import type { WebAuthnAssertion, WebAuthnChallenge } from "./types";

export const fromB64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
export const toB64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const webauthnSupported = () => typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined" && Boolean(navigator.credentials);

/** Asks a security key to sign Core's challenge; the answer Core checks. */
export async function signChallenge(begin: WebAuthnChallenge): Promise<WebAuthnAssertion> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64(begin.challenge),
      rpId: begin.rpId || undefined,
      allowCredentials: (begin.allowCredentialIds ?? []).map((id) => ({ type: "public-key" as const, id: fromB64(id) })),
      userVerification: "preferred",
      timeout: 60000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No security key answered.");
  const r = cred.response as AuthenticatorAssertionResponse;
  return { credentialId: toB64(cred.rawId), clientDataJson: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature) };
}
