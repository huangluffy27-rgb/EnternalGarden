/** Copies bytes into a plain ArrayBuffer-backed view so Web Crypto accepts them. */
export function toBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
