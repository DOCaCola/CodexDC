import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

/** Minimal RFC 6455 server side for the web access socket: text messages, ping and close. */

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const PING_INTERVAL_MS = 30_000;

const OPCODE = { continuation: 0x0, text: 0x1, close: 0x8, ping: 0x9, pong: 0xa } as const;

export interface WebSocketHandlers {
  text(message: string): void;
  close(): void;
}

export function isWebSocketRequest(request: IncomingMessage): boolean {
  return request.headers.upgrade?.toLowerCase() === "websocket" &&
    request.headers["sec-websocket-version"] === "13" &&
    typeof request.headers["sec-websocket-key"] === "string";
}

export function rejectUpgrade(socket: Socket, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Completes the handshake of a request that passed {@link isWebSocketRequest}. */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Socket,
  head: Buffer,
  handlers: WebSocketHandlers,
): WebSocketConnection {
  const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + ACCEPT_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WebSocketConnection(socket, head, handlers);
}

export class WebSocketConnection {
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private closing = false;
  private awaitingPong = false;
  private readonly pingTimer: NodeJS.Timeout;

  constructor(private readonly socket: Socket, head: Buffer, private readonly handlers: WebSocketHandlers) {
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearInterval(this.pingTimer);
      handlers.close();
    });
    // A peer that misses a whole ping interval (a sleeping phone, a dropped network) is gone.
    this.pingTimer = setInterval(() => {
      if (this.awaitingPong) {
        socket.destroy();
        return;
      }
      this.awaitingPong = true;
      this.sendFrame(OPCODE.ping, Buffer.alloc(0));
    }, PING_INTERVAL_MS);
    if (head.length > 0) this.receive(head);
  }

  send(text: string): void {
    if (!this.closing) this.sendFrame(OPCODE.text, Buffer.from(text, "utf8"));
  }

  close(code = 1000): void {
    if (this.closing) return;
    this.closing = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.sendFrame(OPCODE.close, payload);
    this.socket.end();
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (!this.closing) {
      const frame = this.readFrame();
      if (!frame) return;
      this.handleFrame(frame.final, frame.opcode, frame.payload);
    }
  }

  private readFrame(): { final: boolean; opcode: number; payload: Buffer } | null {
    if (this.buffer.length < 2) return null;
    const masked = (this.buffer[1]! & 0x80) !== 0;
    let length = this.buffer[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (this.buffer.length < 4) return null;
      length = this.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (this.buffer.length < 10) return null;
      length = Number(this.buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (!masked || length > MAX_MESSAGE_BYTES) {
      // Clients must mask their frames; oversized frames are refused before buffering them.
      this.close(masked ? 1009 : 1002);
      return null;
    }
    if (this.buffer.length < offset + 4 + length) return null;
    const mask = this.buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
    for (let index = 0; index < payload.length; index += 1) payload[index]! ^= mask[index & 3]!;
    const final = (this.buffer[0]! & 0x80) !== 0;
    const opcode = this.buffer[0]! & 0x0f;
    this.buffer = this.buffer.subarray(offset + 4 + length);
    return { final, opcode, payload };
  }

  private handleFrame(final: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case OPCODE.text:
      case OPCODE.continuation:
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE_BYTES) {
          this.close(1009);
          return;
        }
        if (!final) return;
        this.handlers.text(Buffer.concat(this.fragments).toString("utf8"));
        this.fragments = [];
        this.fragmentBytes = 0;
        return;
      case OPCODE.ping:
        this.sendFrame(OPCODE.pong, payload);
        return;
      case OPCODE.pong:
        this.awaitingPong = false;
        return;
      case OPCODE.close:
        this.close();
        return;
      default:
        // The client only sends text.
        this.close(1003);
    }
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.from([0, payload.length]);
    } else if (payload.length <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    header[0] = 0x80 | opcode;
    this.socket.write(Buffer.concat([header, payload]));
  }
}
