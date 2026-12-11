const VERSION = 0x01;
const NONCE_LEN = 12;

export async function seal(
  plaintext: string,
  keyRaw: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyRaw as NodeJS.BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const ctTag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      new TextEncoder().encode(plaintext) as NodeJS.BufferSource,
    ),
  );
  const out = new Uint8Array(1 + NONCE_LEN + ctTag.length);
  out[0] = VERSION;
  out.set(nonce, 1);
  out.set(ctTag, 1 + NONCE_LEN);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function b64urlDecode(s: string): Uint8Array {
  if (!B64URL_RE.test(s) || s.length % 4 === 1) {
    throw new Error("invalid base64url");
  }
  return new Uint8Array(Buffer.from(s, "base64url"));
}
