// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const bytes = (text: string) => Buffer.from(text, "base64url");

interface Kept {
  owner: string;
  credential: string;
  keyId: string;
  privateKey: string;
  publicKey: string;
  /** One accepted this installation, so the app may read notifications for it. */
  started: boolean;
}

export interface Preview {
  text: string;
  sender?: unknown;
  group?: unknown;
  avatar?: unknown;
}

/** How this computer keeps a secret. Without a safe place nothing is written. */
export interface SecretBox {
  available(): boolean;
  seal(text: string): Buffer;
  open(sealed: Buffer): string;
}

/**
 * What this installation proves itself to One with, and the key that opens chat previews. The page
 * gets the credential's hash and the public key.
 */
export class Identity {
  current: Kept | null = null;

  constructor(
    private readonly file: string,
    private readonly box: SecretBox,
  ) {}

  load() {
    try {
      if (existsSync(this.file) && this.box.available())
        this.current = JSON.parse(this.box.open(readFileSync(this.file)));
    } catch {
      this.current = null;
    }
    return this.current;
  }

  belongsTo(userId: unknown) {
    return typeof userId === "string" && this.current?.owner === sha256(userId);
  }

  /** The same person keeps their identity. Another person gets a new one. */
  prepare(userId: string, deviceId: string) {
    if (!this.belongsTo(userId)) {
      const pair = createECDH("prime256v1");
      pair.generateKeys();
      this.current = {
        owner: sha256(userId),
        credential: randomBytes(32).toString("base64url"),
        keyId: randomUUID(),
        privateKey: pair.getPrivateKey("base64url"),
        publicKey: pair.getPublicKey("base64url"),
        started: false,
      };
      this.save();
    }
    const { keyId, publicKey, credential } = this.current!;
    const token = `desktop:${sha256(`hussh-desktop-push:${credential}`)}`;
    return { deviceId, keyId, publicKey, token };
  }

  setStarted(started: boolean) {
    if (!this.current || this.current.started === started) return;
    this.current.started = started;
    this.save();
  }

  clear() {
    this.current = null;
    rmSync(this.file, { force: true });
  }

  /** The same format as One's public/chat-notification-preview.js. */
  openPreview(data: Record<string, string>, field = "chat_preview"): Preview | null {
    try {
      const [keyId, peer, iv, sealed] = JSON.parse(data[field]!);
      if (keyId !== this.current!.keyId) return null;
      const pair = createECDH("prime256v1");
      pair.setPrivateKey(bytes(this.current!.privateKey));
      const secret = pair.computeSecret(bytes(peer));
      const key = Buffer.from(hkdfSync("sha256", secret, "", `hussh-chat-preview-v1:${keyId}`, 32));
      const body = bytes(sealed);
      const open = createDecipheriv("aes-256-gcm", key, bytes(iv));
      open.setAAD(Buffer.from(`${keyId}:${data.preview_context}`));
      open.setAuthTag(body.subarray(-16));
      const preview = JSON.parse(
        Buffer.concat([open.update(body.subarray(0, -16)), open.final()]).toString(),
      );
      return typeof preview.text === "string" ? preview : null;
    } catch {
      return null;
    }
  }

  private save() {
    if (this.box.available())
      writeFileSync(this.file, this.box.seal(JSON.stringify(this.current)), { mode: 0o600 });
  }
}
