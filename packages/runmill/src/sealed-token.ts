/**
 * The token a sign-in session keeps (`signIn`, design §4.2), so its
 * configuration's `role()` can be asked again at every recheck with the
 * token it signed in with. Sealed with AES-256-GCM under a key derived
 * (HKDF-SHA-256) from the deployment's signing secret, and bound to the
 * session's principal id, so the sign-in hub's storage alone neither reads
 * nor replays it, and a sealed token moved to another principal opens for
 * nobody.
 */

const sealKeys = new Map<string, Promise<CryptoKey>>();

function sealKey(secret: string): Promise<CryptoKey> {
  const hit = sealKeys.get(secret);
  if (hit !== undefined) return hit;
  const key = (async () => {
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("runmill"), info: new TextEncoder().encode("sign-in-token/v1") },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  })();
  // A Worker has one signing secret, or two across a rotation.
  if (sealKeys.size >= 4) sealKeys.delete(sealKeys.keys().next().value!);
  sealKeys.set(secret, key);
  return key;
}

const b64u = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

/** `token`, sealed under `secret` for the principal `bind` names, as `v1.<iv>.<ciphertext>`. */
export async function sealToken(secret: string, token: string, bind: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(bind) },
    await sealKey(secret),
    new TextEncoder().encode(token)
  );
  return `v1.${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}

/** The token {@link sealToken} sealed, or undefined when it can't be opened (another secret, or another principal). */
export async function openToken(secret: string, sealed: string, bind: string): Promise<string | undefined> {
  const [v, iv, ct, extra] = sealed.split(".");
  if (v !== "v1" || iv === undefined || ct === undefined || extra !== undefined) return undefined;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64u(iv), additionalData: new TextEncoder().encode(bind) },
      await sealKey(secret),
      unb64u(ct)
    );
    return new TextDecoder().decode(plain);
  } catch {
    return undefined;
  }
}
