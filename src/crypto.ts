import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Legacy name kept on purpose; see deriveKey. */
export const KDF_CONTEXT = "ghr-pat-key:";

export function deriveKey(secret: string): Buffer {
  // The context string is part of the key: never change it (an earlier rename did, and every stored
  // PAT and GitHub App key became undecryptable). Pinned by a regression test.
  return createHash("sha256").update(`${KDF_CONTEXT}${secret}`).digest();
}

export function encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString("base64")).join(".");
}

export function decrypt(key: Buffer, blob: string): string {
  const [iv, tag, ct] = blob.split(".").map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !ct) throw new Error("malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** Returns SECRET_KEY, or loads/creates `<dataDir>/.secret`. */
export function loadOrCreateSecret(dataDir: string, envSecret: string | undefined): string {
  if (envSecret) return envSecret;
  const file = join(dataDir, ".secret");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  mkdirSync(dataDir, { recursive: true });
  const secret = randomBytes(32).toString("hex");
  writeFileSync(file, secret, { mode: 0o600 });
  chmodSync(file, 0o600);
  return secret;
}

export function hmacSha256Hex(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** Verifies a GitHub `X-Hub-Signature-256` header. */
export function verifyGitHubSignature(secret: string, body: string, header: string | null): boolean {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${hmacSha256Hex(secret, body)}`);
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function randomId(bytes = 4): string {
  return randomBytes(bytes).toString("hex");
}
