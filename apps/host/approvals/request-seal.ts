/**
 * The rules of the approval hub's sealed exchange, once for every side: the relay and the hub (relay.ts) call them, and
 * the extension an agent loads (extension.ts) carries this function's source, written into it with the launch. They
 * live inside the one function so that it reads only its argument and what every runtime has (Buffer, JSON): a minified
 * build renames what they use of one another together with them, and the copy written into the extension still runs.
 */
import type { createCipheriv, createDecipheriv, createHash, createHmac } from "node:crypto";

export type SealingCrypto = {
  createCipheriv: typeof createCipheriv; createDecipheriv: typeof createDecipheriv; createHash: typeof createHash; createHmac: typeof createHmac;
};
type Side = "request" | "answer";

export function sealing(crypto: SealingCrypto) {
  const IV_BYTES = 12;
  const TAG_BYTES = 16;
  /** What a sealed text is bound to: which side sent it, in which exchange, and the process a request names. */
  const boundTo = (side: Side, nonce: string, pid?: number): Buffer =>
    Buffer.from(JSON.stringify(pid === undefined ? [side, nonce] : [side, nonce, pid]));
  return {
    IV_BYTES,
    /** The name of a launch's key on the wire: the key itself never goes over it. */
    keyDigest: (key: string): string => crypto.createHash("sha256").update(key).digest("hex"),
    /** A key of its own for sealing, apart from the digest that names the launch. */
    sealingKey: (key: string): Buffer => crypto.createHmac("sha256", key).update("ovis approvals seal").digest(),
    /** `text` sealed with AES-256-GCM: base64 of the iv, the body and the tag. */
    sealText(sealKey: Buffer, side: Side, nonce: string, text: string, iv: Buffer, pid?: number): string {
      const cipher = crypto.createCipheriv("aes-256-gcm", sealKey, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(boundTo(side, nonce, pid));
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
    },
    /** The text sealed under this key, side, nonce and process, or null for anything else. */
    openText(sealKey: Buffer, side: Side, nonce: string, sealed: unknown, pid?: number): string | null {
      if (typeof sealed !== "string") return null;
      const bytes = Buffer.from(sealed, "base64");
      if (bytes.length < IV_BYTES + TAG_BYTES) return null;
      try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", sealKey, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
        decipher.setAAD(boundTo(side, nonce, pid));
        decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
        return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },
    /** One request line: the launch's key digest, the nonce, the process that sends it, and the event sealed. */
    requestLine: (digest: string, nonce: string, pid: number | undefined, sealed: string): string =>
      JSON.stringify(pid === undefined ? { launch: digest, nonce, sealed } : { launch: digest, nonce, pid, sealed }) + "\n",
  };
}
