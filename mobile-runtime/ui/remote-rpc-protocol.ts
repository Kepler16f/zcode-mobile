/**
 * Official ZCode 4.0.0 Web Remote Control RPC Frame Transport (`rpc-frame` / `rpc-frame-ack`).
 * Matches the framing, IEEE-802.3 CRC32 verification, fragment reassembly, and replay ack
 * semantics implemented in ZCode desktop & official `/remote/v4/4.0.0/` clients.
 */
import { Emitter, VSBuffer, type Event, type IMessagePassingProtocol } from "@zcode/rpc";

export const RPC_FRAME_LIMITS = {
  maxPhysicalFrameBytes: 1024 * 1024,
  maxMessageBytes: 16 * 1024 * 1024,
  maxFragments: 64,
  assemblyTimeoutMs: 30_000,
  highWaterMarkBytes: 2 * 1024 * 1024,
  lowWaterMarkBytes: 1024 * 1024,
  replayBufferMaxBytes: 8 * 1024 * 1024,
  replayBufferGraceMs: 30_000,
} as const;

export interface RpcFrameIdentity {
  bridgeSessionId: string;
  bridgeGeneration?: number;
  recoveryId?: string;
}

export interface RpcFrameEnvelope extends RpcFrameIdentity {
  zcode_type: "rpc-frame";
  seq: number;
  messageSeq: number;
  fragmentIndex: number;
  fragmentCount: number;
  messageBytes: number;
  checksum: { algorithm: "crc32"; value: string };
  dataBase64: string;
}

export interface RpcFrameAckEnvelope extends RpcFrameIdentity {
  zcode_type: "rpc-frame-ack";
  ackMessageSeq: number;
}

export type RpcTransportPayload = RpcFrameEnvelope | RpcFrameAckEnvelope;

export interface RpcDegradedFault {
  reasonCode: string;
  terminal: boolean;
  messageSeq?: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Hex(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  const chunks: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
    chunks.push(
      B64_ALPHABET[b0 >>> 2] ?? "A",
      B64_ALPHABET[((b0 & 3) << 4) | (b1 >>> 4)] ?? "A",
      has1 ? (B64_ALPHABET[((b1 & 15) << 2) | (b2 >>> 6)] ?? "A") : "=",
      has2 ? (B64_ALPHABET[b2 & 63] ?? "A") : "=",
    );
    if (chunks.length >= 16384) {
      out += chunks.join("");
      chunks.length = 0;
    }
  }
  return out + chunks.join("");
}

export function decodeBase64(b64: string): Uint8Array | null {
  if (!b64 || b64.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) {
    return null;
  }
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((b64.length / 4) * 3 - pad);
  let ptr = 0;
  for (let i = 0; i < b64.length; i += 4) {
    const c0 = B64_ALPHABET.indexOf(b64[i] ?? "");
    const c1 = B64_ALPHABET.indexOf(b64[i + 1] ?? "");
    const ch2 = b64[i + 2] ?? "";
    const ch3 = b64[i + 3] ?? "";
    const c2 = ch2 === "=" ? 0 : B64_ALPHABET.indexOf(ch2);
    const c3 = ch3 === "=" ? 0 : B64_ALPHABET.indexOf(ch3);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    const word = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (ptr < out.length) out[ptr++] = (word >>> 16) & 0xff;
    if (ptr < out.length) out[ptr++] = (word >>> 8) & 0xff;
    if (ptr < out.length) out[ptr++] = word & 0xff;
  }
  return out;
}

const textEncoder = new TextEncoder();

function envelopeBytes(payload: RpcFrameEnvelope): number {
  return textEncoder.encode(
    JSON.stringify({ type: "data", payload, client_ts: Number.MAX_SAFE_INTEGER }),
  ).byteLength;
}

export function encodeRpcMessageToFrames(
  bytes: Uint8Array,
  params: RpcFrameIdentity & { firstPhysicalSeq: number; messageSeq: number; maxPhysicalFrameBytes?: number },
): RpcFrameEnvelope[] {
  if (bytes.byteLength === 0) throw new Error("remote.rpcFrame.emptyMessage");
  if (bytes.byteLength > RPC_FRAME_LIMITS.maxMessageBytes) {
    throw new Error("remote.rpcFrame.messageTooLarge");
  }
  const maxPhysical = Math.min(
    params.maxPhysicalFrameBytes ?? RPC_FRAME_LIMITS.maxPhysicalFrameBytes,
    RPC_FRAME_LIMITS.maxPhysicalFrameBytes,
  );
  const checksum = { algorithm: "crc32" as const, value: crc32Hex(bytes) };
  const identity: RpcFrameIdentity = {
    bridgeSessionId: params.bridgeSessionId,
    ...(params.bridgeGeneration !== undefined ? { bridgeGeneration: params.bridgeGeneration } : {}),
    ...(params.recoveryId !== undefined ? { recoveryId: params.recoveryId } : {}),
  };

  let fragmentCount = 1;
  let maxChunkBytes = 0;
  for (;;) {
    const endSeq = params.firstPhysicalSeq + fragmentCount - 1;
    const probeEnvelope: RpcFrameEnvelope = {
      zcode_type: "rpc-frame",
      ...identity,
      seq: endSeq,
      messageSeq: params.messageSeq,
      fragmentIndex: fragmentCount - 1,
      fragmentCount,
      messageBytes: bytes.byteLength,
      checksum,
      dataBase64: "",
    };
    const overhead = envelopeBytes(probeEnvelope);
    const availableB64 = maxPhysical - overhead;
    maxChunkBytes = Math.floor(availableB64 / 4) * 3;
    if (maxChunkBytes < 1) throw new Error("remote.rpcFrame.envelopeTooLarge");
    const needed = Math.ceil(bytes.byteLength / maxChunkBytes);
    if (needed > RPC_FRAME_LIMITS.maxFragments) {
      throw new Error("remote.rpcFrame.fragmentLimitExceeded");
    }
    if (needed <= fragmentCount) break;
    fragmentCount = needed;
  }

  const frames: RpcFrameEnvelope[] = [];
  for (let i = 0; i < fragmentCount; i++) {
    const start = i * maxChunkBytes;
    const end = Math.min(bytes.byteLength, start + maxChunkBytes);
    frames.push({
      zcode_type: "rpc-frame",
      ...identity,
      seq: params.firstPhysicalSeq + i,
      messageSeq: params.messageSeq,
      fragmentIndex: i,
      fragmentCount,
      messageBytes: bytes.byteLength,
      checksum,
      dataBase64: encodeBase64(bytes.subarray(start, end)),
    });
  }
  return frames;
}

export function isRpcTransportPayload(payload: unknown): payload is RpcTransportPayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const zt = (payload as { zcode_type?: unknown }).zcode_type;
  return zt === "rpc-frame" || zt === "rpc-frame-ack";
}

function matchesIdentity(identity: RpcFrameIdentity, payload: RpcFrameIdentity): boolean {
  if (payload.bridgeSessionId !== identity.bridgeSessionId) return false;
  if (identity.bridgeGeneration !== undefined && payload.bridgeGeneration !== undefined) {
    if (payload.bridgeGeneration !== identity.bridgeGeneration) return false;
  }
  if (identity.recoveryId !== undefined && payload.recoveryId !== undefined) {
    if (payload.recoveryId !== identity.recoveryId) return false;
  }
  return true;
}

interface OutboundBatch {
  messageSeq: number;
  frames: RpcFrameEnvelope[];
  outerBytes: number;
  queuedAt: number;
  nextFrameIndex: number;
}

interface InboundAssembly {
  messageSeq: number;
  fragmentCount: number;
  messageBytes: number;
  checksumValue: string;
  fragments: Array<Uint8Array | undefined>;
  receivedCount: number;
  expiresAt: number;
}

export interface RemoteRelayRpcProtocolOptions extends RpcFrameIdentity {
  sendFrame: (frame: RpcTransportPayload) => boolean;
  measureFrameBytes?: (frame: RpcTransportPayload) => number;
  now?: () => number;
}

export class RemoteRelayRpcProtocol {
  private readonly identity: RpcFrameIdentity;
  private readonly sendFrame: (frame: RpcTransportPayload) => boolean;
  private readonly measureFrameBytes: (frame: RpcTransportPayload) => number;
  private readonly now: () => number;

  private readonly onMessageEmitter = new Emitter<VSBuffer>();
  private readonly saturatedEmitter = new Emitter<void>();
  private readonly drainedEmitter = new Emitter<void>();
  private readonly degradedEmitter = new Emitter<RpcDegradedFault>();

  private readonly outboundBatches: OutboundBatch[] = [];
  private readonly assemblies = new Map<number, InboundAssembly>();
  private readonly queuedInbound: RpcTransportPayload[] = [];
  private highestReceivedMessageSeq = 0;

  private pendingAckMessageSeq: number | null = null;
  private nextPhysicalSeq = 1;
  private nextMessageSeq = 1;
  private highestFullySentMessageSeq = 0;
  private lastAckedMessageSeq = 0;
  private unacknowledgedByteCount = 0;
  private saturated = false;
  private disposed = false;
  private degraded = false;
  private flushing = false;
  private outboundCallDepth = 0;
  private assemblyTimer: ReturnType<typeof setTimeout> | undefined;

  readonly onDegraded: Event<RpcDegradedFault> = this.degradedEmitter.event;
  readonly onSaturated: Event<void> = this.saturatedEmitter.event;
  readonly onDrained: Event<void> = this.drainedEmitter.event;

  readonly protocol: IMessagePassingProtocol = {
    onMessage: this.onMessageEmitter.event,
    send: (buffer: VSBuffer) => this.reserveMessage(buffer.buffer),
    drain: () => Promise.resolve(),
  };

  constructor(options: RemoteRelayRpcProtocolOptions) {
    this.identity = {
      bridgeSessionId: options.bridgeSessionId,
      ...(options.bridgeGeneration !== undefined ? { bridgeGeneration: options.bridgeGeneration } : {}),
      ...(options.recoveryId !== undefined ? { recoveryId: options.recoveryId } : {}),
    };
    this.sendFrame = options.sendFrame;
    this.measureFrameBytes =
      options.measureFrameBytes ??
      ((frame) => textEncoder.encode(JSON.stringify({ type: "data", payload: frame })).byteLength);
    this.now = options.now ?? Date.now;
  }

  getBridgeSessionId(): string {
    return this.identity.bridgeSessionId;
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  markDegraded(reasonCode = "remote.rpcFrame.manuallyDegraded"): void {
    this.enterDegraded({ reasonCode, terminal: true });
  }

  private reserveMessage(bytes: Uint8Array): void {
    if (this.disposed || this.degraded) return;
    let frames: RpcFrameEnvelope[];
    try {
      frames = encodeRpcMessageToFrames(bytes, {
        ...this.identity,
        firstPhysicalSeq: this.nextPhysicalSeq,
        messageSeq: this.nextMessageSeq,
      });
    } catch (e) {
      this.enterDegraded({
        reasonCode: e instanceof Error ? e.message : "remote.rpcFrame.encodingFailed",
        terminal: true,
      });
      return;
    }

    let outerBytes = 0;
    for (const f of frames) outerBytes += this.measureFrameBytes(f);
    if (this.unacknowledgedByteCount + outerBytes > RPC_FRAME_LIMITS.replayBufferMaxBytes) {
      this.enterDegraded({
        reasonCode: "remote.rpcFrame.replayBufferExceeded",
        terminal: true,
        messageSeq: this.nextMessageSeq,
      });
      return;
    }

    const messageSeq = this.nextMessageSeq;
    const lastFrame = frames[frames.length - 1]!;
    this.outboundBatches.push({
      messageSeq,
      frames,
      outerBytes,
      queuedAt: this.now(),
      nextFrameIndex: 0,
    });
    this.unacknowledgedByteCount += outerBytes;
    this.nextMessageSeq += 1;
    this.nextPhysicalSeq = lastFrame.seq + 1;
    if (!this.saturated && this.unacknowledgedByteCount > RPC_FRAME_LIMITS.highWaterMarkBytes) {
      this.saturated = true;
      this.saturatedEmitter.fire();
    }
    this.flushPendingFrames();
  }

  private invokeSend(frame: RpcTransportPayload): boolean {
    this.outboundCallDepth += 1;
    try {
      return this.sendFrame(frame) !== false;
    } catch {
      this.enterDegraded({ reasonCode: "remote.rpcFrame.sendFailed", terminal: true });
      return false;
    } finally {
      this.outboundCallDepth -= 1;
    }
  }

  flushPendingFrames(): boolean {
    if (this.disposed || this.degraded || this.flushing) return false;
    this.flushing = true;
    let ok = true;
    try {
      for (;;) {
        if (this.disposed || this.degraded) {
          ok = false;
          break;
        }
        if (this.pendingAckMessageSeq !== null) {
          const ackSeq = this.pendingAckMessageSeq;
          if (
            !this.invokeSend({
              zcode_type: "rpc-frame-ack",
              ...this.identity,
              ackMessageSeq: ackSeq,
            }) ||
            this.degraded ||
            this.disposed
          ) {
            ok = false;
            break;
          }
          if (this.pendingAckMessageSeq === ackSeq) {
            this.pendingAckMessageSeq = null;
          }
          this.drainQueuedInbound();
          continue;
        }
        const batch = this.outboundBatches.find((b) => b.nextFrameIndex < b.frames.length);
        if (!batch) break;
        const frame = batch.frames[batch.nextFrameIndex];
        if (!frame || !this.invokeSend(frame) || this.degraded || this.disposed) {
          ok = false;
          break;
        }
        batch.nextFrameIndex += 1;
        if (batch.nextFrameIndex === batch.frames.length) {
          this.highestFullySentMessageSeq = Math.max(
            this.highestFullySentMessageSeq,
            batch.messageSeq,
          );
        }
        this.drainQueuedInbound();
      }
    } finally {
      this.flushing = false;
    }
    if (!this.disposed && !this.degraded) {
      this.drainQueuedInbound();
    }
    return ok && this.pendingAckMessageSeq === null;
  }

  replayUnacknowledged(): boolean {
    if (this.disposed || this.degraded) return false;
    for (const batch of this.outboundBatches) {
      batch.nextFrameIndex = 0;
    }
    return this.flushPendingFrames();
  }

  acceptPayload(payload: unknown): boolean {
    if (this.disposed || this.degraded || !isRpcTransportPayload(payload)) return false;
    if (!matchesIdentity(this.identity, payload)) return false;
    if (this.outboundCallDepth > 0) {
      this.queuedInbound.push(payload);
      return true;
    }
    this.processInbound(payload);
    return true;
  }

  private drainQueuedInbound(): void {
    if (this.outboundCallDepth > 0 || this.disposed || this.degraded) return;
    while (this.queuedInbound.length > 0 && !this.disposed && !this.degraded) {
      const next = this.queuedInbound.shift();
      if (next) this.processInbound(next);
    }
  }

  private processInbound(payload: RpcTransportPayload): void {
    if (payload.zcode_type === "rpc-frame-ack") {
      this.processAck(payload.ackMessageSeq);
      return;
    }
    if (
      !Number.isSafeInteger(payload.messageSeq) ||
      payload.messageSeq < 1 ||
      !Number.isSafeInteger(payload.fragmentCount) ||
      payload.fragmentCount < 1 ||
      payload.fragmentCount > RPC_FRAME_LIMITS.maxFragments ||
      !Number.isSafeInteger(payload.fragmentIndex) ||
      payload.fragmentIndex < 0 ||
      payload.fragmentIndex >= payload.fragmentCount ||
      !Number.isSafeInteger(payload.messageBytes) ||
      payload.messageBytes < 1 ||
      payload.messageBytes > RPC_FRAME_LIMITS.maxMessageBytes
    ) {
      this.enterDegraded({ reasonCode: "remote.rpcFrame.invalidPayload", terminal: true });
      return;
    }

    // Already delivered duplicate logical message -> re-ack immediately.
    if (payload.messageSeq <= this.highestReceivedMessageSeq) {
      this.queueAck(payload.messageSeq);
      return;
    }

    const decoded = decodeBase64(payload.dataBase64);
    if (!decoded || decoded.byteLength === 0) {
      this.enterDegraded({ reasonCode: "remote.rpcFrame.invalidBase64", terminal: true });
      return;
    }

    let assembly = this.assemblies.get(payload.messageSeq);
    if (!assembly) {
      if (this.assemblies.size >= 32) {
        this.enterDegraded({ reasonCode: "remote.rpcFrame.tooManyAssemblies", terminal: true });
        return;
      }
      assembly = {
        messageSeq: payload.messageSeq,
        fragmentCount: payload.fragmentCount,
        messageBytes: payload.messageBytes,
        checksumValue: payload.checksum?.value ?? "",
        fragments: new Array<Uint8Array | undefined>(payload.fragmentCount),
        receivedCount: 0,
        expiresAt: this.now() + RPC_FRAME_LIMITS.assemblyTimeoutMs,
      };
      this.assemblies.set(payload.messageSeq, assembly);
    } else if (
      assembly.fragmentCount !== payload.fragmentCount ||
      assembly.messageBytes !== payload.messageBytes ||
      assembly.checksumValue !== (payload.checksum?.value ?? "")
    ) {
      this.enterDegraded({
        reasonCode: "remote.rpcFrame.assemblyMetadataMismatch",
        terminal: true,
        messageSeq: payload.messageSeq,
      });
      return;
    }

    if (!assembly.fragments[payload.fragmentIndex]) {
      assembly.fragments[payload.fragmentIndex] = decoded;
      assembly.receivedCount += 1;
    }

    if (assembly.receivedCount < assembly.fragmentCount) {
      this.scheduleAssemblyTimer();
      return;
    }

    this.assemblies.delete(payload.messageSeq);
    if (this.assemblies.size === 0) this.clearAssemblyTimer();

    const full = new Uint8Array(assembly.messageBytes);
    let offset = 0;
    for (let i = 0; i < assembly.fragmentCount; i++) {
      const part = assembly.fragments[i];
      if (!part || offset + part.byteLength > full.byteLength) {
        this.enterDegraded({
          reasonCode: "remote.rpcFrame.lengthMismatch",
          terminal: true,
          messageSeq: payload.messageSeq,
        });
        return;
      }
      full.set(part, offset);
      offset += part.byteLength;
    }
    if (offset !== assembly.messageBytes || crc32Hex(full) !== assembly.checksumValue) {
      this.enterDegraded({
        reasonCode: "remote.rpcFrame.checksumMismatch",
        terminal: true,
        messageSeq: payload.messageSeq,
      });
      return;
    }

    this.highestReceivedMessageSeq = Math.max(this.highestReceivedMessageSeq, payload.messageSeq);
    try {
      this.onMessageEmitter.fire(VSBuffer.wrap(full));
    } catch {
      this.enterDegraded({
        reasonCode: "remote.rpcFrame.deliveryFailed",
        terminal: true,
        messageSeq: payload.messageSeq,
      });
      return;
    }
    this.queueAck(payload.messageSeq);
  }

  private queueAck(messageSeq: number): void {
    if (this.disposed || this.degraded) return;
    if (this.pendingAckMessageSeq === null || messageSeq > this.pendingAckMessageSeq) {
      this.pendingAckMessageSeq = messageSeq;
    }
    this.flushPendingFrames();
  }

  private processAck(ackMessageSeq: number): void {
    if (ackMessageSeq <= this.lastAckedMessageSeq) return;
    if (ackMessageSeq > this.highestFullySentMessageSeq) {
      this.enterDegraded({
        reasonCode: "remote.rpcFrame.futureAck",
        terminal: true,
        messageSeq: ackMessageSeq,
      });
      return;
    }
    let releasedBytes = 0;
    while (this.outboundBatches.length > 0 && this.outboundBatches[0]!.messageSeq <= ackMessageSeq) {
      const removed = this.outboundBatches.shift()!;
      releasedBytes += removed.outerBytes;
    }
    this.unacknowledgedByteCount = Math.max(0, this.unacknowledgedByteCount - releasedBytes);
    this.lastAckedMessageSeq = ackMessageSeq;
    if (this.saturated && this.unacknowledgedByteCount <= RPC_FRAME_LIMITS.lowWaterMarkBytes) {
      this.saturated = false;
      this.drainedEmitter.fire();
    }
  }

  private scheduleAssemblyTimer(): void {
    if (this.assemblyTimer || this.assemblies.size === 0) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const a of this.assemblies.values()) {
      if (a.expiresAt < nextExpiry) nextExpiry = a.expiresAt;
    }
    if (!Number.isFinite(nextExpiry)) return;
    this.assemblyTimer = setTimeout(() => {
      this.assemblyTimer = undefined;
      const now = this.now();
      for (const a of this.assemblies.values()) {
        if (now >= a.expiresAt) {
          this.enterDegraded({
            reasonCode: "remote.rpcFrame.assemblyTimeout",
            terminal: true,
            messageSeq: a.messageSeq,
          });
          return;
        }
      }
      this.scheduleAssemblyTimer();
    }, Math.max(0, nextExpiry - this.now()));
  }

  private clearAssemblyTimer(): void {
    if (this.assemblyTimer) {
      clearTimeout(this.assemblyTimer);
      this.assemblyTimer = undefined;
    }
  }

  private enterDegraded(fault: RpcDegradedFault): void {
    if (this.disposed || this.degraded) return;
    this.degraded = true;
    this.clearAssemblyTimer();
    this.assemblies.clear();
    this.outboundBatches.length = 0;
    this.queuedInbound.length = 0;
    this.pendingAckMessageSeq = null;
    this.unacknowledgedByteCount = 0;
    this.saturated = false;
    this.degradedEmitter.fire(fault);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAssemblyTimer();
    this.assemblies.clear();
    this.outboundBatches.length = 0;
    this.queuedInbound.length = 0;
    this.pendingAckMessageSeq = null;
    this.unacknowledgedByteCount = 0;
    this.onMessageEmitter.dispose();
    this.saturatedEmitter.dispose();
    this.drainedEmitter.dispose();
    this.degradedEmitter.dispose();
  }
}
