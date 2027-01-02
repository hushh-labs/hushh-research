// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function computeWebSocketAcceptKey(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

export interface WsClientHandlers {
  onOpen?(): void;
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
  onError(error: Error): void;
}

export interface WsClientOptions {
  url: string;
  headers?: Record<string, string>;
  maxFrameBytes: number;
  connectTimeoutMs?: number;
}

export function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

/**
 * Minimal RFC 6455 WebSocket client built on Node stdlib so custom
 * Authorization bearer headers and strict frame-size limits work identically
 * across Node 24 and Electron without extra runtime dependencies.
 */
export class WsClient {
  private socket: Duplex | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private closed = false;
  private opened = false;
  private closeEmitted = false;
  private closeCode = 1006;
  private closeReason = "";
  private readonly handlers: WsClientHandlers;
  private readonly maxFrameBytes: number;

  constructor(
    private readonly options: WsClientOptions,
    handlers: WsClientHandlers,
  ) {
    this.handlers = handlers;
    this.maxFrameBytes = options.maxFrameBytes;
    this.connect();
  }

  get isOpen(): boolean {
    return this.opened && !this.closed;
  }

  sendText(text: string): void {
    if (!this.isOpen || !this.socket) {
      throw new Error("WebSocket is not open.");
    }
    const payload = Buffer.from(text, "utf8");
    if (payload.length > this.maxFrameBytes) {
      throw new Error("WebSocket frame exceeds maximum allowed size.");
    }
    this.socket.write(encodeClientFrame(0x1, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
      try {
        socket.write(encodeClientFrame(0x8, payload));
      } catch {
        // Ignore write errors while tearing down.
      }
      socket.end();
      socket.destroy();
    }
    this.emitClose();
  }

  private connect(): void {
    let parsed: URL;
    try {
      parsed = new URL(this.options.url);
    } catch {
      this.handlers.onError(new Error("Invalid WebSocket URL."));
      this.emitClose();
      return;
    }
    const isSecure = parsed.protocol === "wss:";
    const key = randomBytes(16).toString("base64");
    const expectedAccept = computeWebSocketAcceptKey(key);
    const requestFn = isSecure ? httpsRequest : httpRequest;

    const req = requestFn({
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...this.options.headers,
      },
      timeout: this.options.connectTimeoutMs ?? 30_000,
    });

    req.on("upgrade", (res, socket, head) => {
      const accept = String(res.headers["sec-websocket-accept"] ?? "");
      if (accept !== expectedAccept) {
        socket.destroy();
        this.handlers.onError(new Error("WebSocket handshake mismatch."));
        this.emitClose();
        return;
      }
      if (this.closed) {
        socket.destroy();
        return;
      }
      req.setTimeout(0); // It was for connecting. A quiet connection is fine.
      this.socket = socket;
      this.opened = true;
      socket.on("data", (chunk: Buffer) => this.onData(chunk));
      socket.on("error", (error: Error) => {
        if (!this.closed) this.handlers.onError(error);
      });
      socket.on("close", () => {
        this.closed = true;
        this.emitClose();
      });
      this.handlers.onOpen?.();
      if (head.length > 0) this.onData(head);
    });

    req.on("response", (res) => {
      res.resume();
      this.closeCode = res.statusCode === 401 || res.statusCode === 403 ? 1008 : 1006;
      this.closeReason = `HTTP ${res.statusCode ?? 0}`;
      this.handlers.onError(new Error(`WebSocket upgrade refused (${res.statusCode ?? 0}).`));
      this.emitClose();
    });

    req.on("timeout", () => {
      req.destroy(new Error("WebSocket connection timed out."));
    });

    req.on("error", (error) => {
      if (!this.closed) this.handlers.onError(error);
      this.emitClose();
    });

    req.end();
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (!this.closed && this.buffer.length >= 2) {
      const first = this.buffer[0]!;
      const second = this.buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxFrameBytes)) {
          this.close(1009, "frame too large");
          return;
        }
        length = Number(big);
        offset = 10;
      }

      if (length > this.maxFrameBytes) {
        this.close(1009, "frame too large");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + length) return;

      const payload = Buffer.from(this.buffer.subarray(offset + maskLen, offset + maskLen + length));
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ mask[i & 3]!;
        }
      }
      this.buffer = this.buffer.subarray(offset + maskLen + length);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.closeCode = code;
      this.closeReason = reason;
      this.closed = true;
      this.socket?.end();
      this.socket?.destroy();
      this.emitClose();
      return;
    }
    if (opcode === 0x9) {
      if (this.socket && !this.socket.destroyed) {
        this.socket.write(encodeClientFrame(0xa, payload));
      }
      return;
    }
    if (opcode === 0xa) {
      return;
    }
    if (opcode === 0x1 || opcode === 0x0) {
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxFrameBytes) {
        this.close(1009, "frame too large");
        return;
      }
      this.fragments.push(payload);
      if (fin) {
        const text = Buffer.concat(this.fragments).toString("utf8");
        this.fragments = [];
        this.fragmentBytes = 0;
        this.handlers.onMessage(text);
      }
      return;
    }
    this.close(1003, "unsupported frame");
  }

  private emitClose(): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.closed = true;
    this.opened = false;
    this.handlers.onClose(this.closeCode, this.closeReason);
  }
}
