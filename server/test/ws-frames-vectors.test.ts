/**
 * WS 帧固定向量逐条断言（docs/contract/vectors/ws-frames.json，契约 §9）。
 *
 * 客户端向量：`parseClientFrame` 后与原对象逐字段一致；
 * 服务端向量：用构造器生成后 `encodeServerFrame` 再解析，与原对象一致。
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  WS_CLIENT_FRAME_TYPES,
  WS_CLOSE_CODES,
  WS_PROTOCOL_VERSION,
  WS_SERVER_FRAME_TYPES,
  authOkFrame,
  encodeServerFrame,
  errorFrame,
  messageFrame,
  parseClientFrame,
  pongFrame,
  receiptFrame,
  relationFrame,
  requestFrame,
  resumeDoneFrame,
  type WsServerFrame,
} from "../src/ws-frames";
import { WS_SERVER_ERROR_CODES } from "../src/errors";

interface FrameVector {
  name: string;
  direction: "client" | "server";
  frame: Record<string, unknown> & {
    type: string;
    v: number;
    data: Record<string, unknown>;
  };
}

interface VectorFile {
  version: number;
  frames: FrameVector[];
}

function readVectors(): VectorFile {
  const raw = env.CONTRACT_VECTORS;
  if (raw === undefined || raw === "") {
    throw new Error("CONTRACT_VECTORS binding missing");
  }
  const all = JSON.parse(raw) as Record<string, VectorFile>;
  const file = all["ws-frames.json"];
  if (file === undefined) {
    throw new Error("ws-frames.json vector file missing");
  }
  return file;
}

function buildServerFrame(vector: FrameVector): WsServerFrame {
  const frame = vector.frame;
  const data = frame.data as Record<string, unknown>;
  switch (frame.type) {
    case "auth_ok":
      return authOkFrame(data.accessExpiresAt as number);
    case "message":
      return messageFrame({
        messageId: data.messageId as string,
        serverSeq: data.serverSeq as number,
        envelope: data.envelope as string,
        receivedAt: data.receivedAt as number,
      });
    case "receipt":
      return receiptFrame(
        data.messageId as string,
        data.status as "delivered" | "undelivered" | "expired",
      );
    case "request":
      return requestFrame(
        data.change as "created" | "accepted" | "rejected",
        data.pendingCount as number,
      );
    case "relation":
      return relationFrame(
        data.change as "blocked" | "unblocked",
        data.blockedCount as number,
      );
    case "error":
      return errorFrame(
        data.code as (typeof WS_SERVER_ERROR_CODES)[number],
        {
          message: data.message as string | undefined,
          retryAfterMs: data.retryAfterMs as number | undefined,
          requestId: data.requestId as string | undefined,
        },
      );
    case "resume_done":
      return resumeDoneFrame(data.lastSeq as number, data.hasMore as boolean);
    case "pong":
      return pongFrame();
    default:
      throw new Error(`unknown server frame type ${frame.type}`);
  }
}

const vectors = readVectors();
const frames = vectors.frames;

describe("ws-frames.json vectors", () => {
  it("declares protocol version 1 and 12 unique frames", () => {
    expect(vectors.version).toBe(WS_PROTOCOL_VERSION);
    expect(frames).toHaveLength(12);
    const names = new Set(frames.map((frame) => frame.name));
    expect(names.size).toBe(12);
  });

  it("covers every client and server frame type", () => {
    const clientTypes = new Set(
      frames.filter((entry) => entry.direction === "client").map((entry) => entry.frame.type),
    );
    const serverTypes = new Set(
      frames.filter((entry) => entry.direction === "server").map((entry) => entry.frame.type),
    );
    expect([...clientTypes].sort()).toEqual([...WS_CLIENT_FRAME_TYPES].sort());
    expect([...serverTypes].sort()).toEqual([...WS_SERVER_FRAME_TYPES].sort());
  });

  it.each(frames.map((entry) => [entry.name, entry] as const))(
    "%s round-trips",
    (_name, entry) => {
      if (entry.direction === "client") {
        const parsed = parseClientFrame(JSON.stringify(entry.frame));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(JSON.parse(JSON.stringify(parsed.frame))).toEqual(entry.frame);
        }
        return;
      }

      const built = buildServerFrame(entry);
      expect(JSON.parse(encodeServerFrame(built))).toEqual(entry.frame);
    },
  );

  it("close codes and WS error codes match the contract", () => {
    expect([...WS_CLOSE_CODES]).toEqual([
      1000, 1001, 1013, 4400, 4401, 4403, 4408, 4409, 4429, 4500,
    ]);
    expect([...WS_SERVER_ERROR_CODES]).toEqual([
      "AUTH_FAILED",
      "FORBIDDEN",
      "NETWORK",
      "RATE_LIMITED",
      "INTERNAL",
      "INVALID_INPUT",
    ]);
  });
});
