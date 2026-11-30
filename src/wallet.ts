import { Keypair } from "@solana/web3.js";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The bot's own trading wallet. It is NOT the owner's Phantom wallet.
 * The secret key is encrypted at rest (scrypt + AES-256-GCM) with BOT_WALLET_PASSPHRASE.
 */
interface Stored { pubkey: string; salt: string; iv: string; tag: string; data: string }

export function encryptSecret(secret: Uint8Array, passphrase: string, pubkey: string): Stored {
  const salt = randomBytes(16), iv = randomBytes(12);
  const k = scryptSync(passphrase, salt, 32);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const data = Buffer.concat([c.update(secret), c.final()]);
  return { pubkey, salt: salt.toString("hex"), iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), data: data.toString("hex") };
}

export function decryptSecret(s: Stored, passphrase: string): Uint8Array {
  const k = scryptSync(passphrase, Buffer.from(s.salt, "hex"), 32);
  const d = createDecipheriv("aes-256-gcm", k, Buffer.from(s.iv, "hex"));
  d.setAuthTag(Buffer.from(s.tag, "hex"));
  return new Uint8Array(Buffer.concat([d.update(Buffer.from(s.data, "hex")), d.final()]));
}

/**
 * Load order: BOT_WALLET_ENCRYPTED env (encrypted backup, survives redeploys) -> file -> create new.
 * On creation the encrypted blob is printed once so it can be saved as BOT_WALLET_ENCRYPTED in the
 * hosting dashboard. Without the passphrase the blob is useless.
 */
export function exportBotWallet(kp: Keypair, passphrase: string): string {
  return JSON.stringify(encryptSecret(kp.secretKey, passphrase, kp.publicKey.toBase58()));
}

export function loadOrCreateBotWallet(path: string, passphrase: string | undefined, encryptedEnv?: string): Keypair {
  if (!passphrase || passphrase.length < 12) throw new Error("Set BOT_WALLET_PASSPHRASE (12+ characters).");
  if (encryptedEnv) return Keypair.fromSecretKey(decryptSecret(JSON.parse(encryptedEnv), passphrase));
  if (existsSync(path)) {
    const s: Stored = JSON.parse(readFileSync(path, "utf8"));
    return Keypair.fromSecretKey(decryptSecret(s, passphrase));
  }
  const kp = Keypair.generate();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(encryptSecret(kp.secretKey, passphrase, kp.publicKey.toBase58()), null, 2));
  chmodSync(path, 0o600);
  console.log("\n[wallet] NEW bot wallet created. Back it up: add this as the BOT_WALLET_ENCRYPTED variable:\n" +
    JSON.stringify(encryptSecret(kp.secretKey, passphrase, kp.publicKey.toBase58())) + "\n");
  return kp;
}
