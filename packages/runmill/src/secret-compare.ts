/**
 * Compare a presented credential with a configured secret in time that does
 * not depend on where they first differ or on their lengths.
 */
const encoder = new TextEncoder();

type TimingSafeSubtle = SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

/**
 * Whether `a` equals `b`. Both are hashed with SHA-256 first, so the
 * comparison always runs over two 32-byte digests whatever the inputs'
 * lengths. Workers provide `crypto.subtle.timingSafeEqual`; elsewhere (Node,
 * Bun) the digests are compared with a fold over every byte.
 */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const subtle = crypto.subtle as TimingSafeSubtle;
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(da, db);
  return bytesEqual(new Uint8Array(da), new Uint8Array(db));
}

/** Fixed-time equality of two byte arrays of the same length. */
export function bytesEqual(x: Uint8Array, y: Uint8Array): boolean {
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
