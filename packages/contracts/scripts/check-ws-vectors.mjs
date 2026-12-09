import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ERROR_CODES } from "../src/errors.ts";
import { DELIVERY_STATUSES } from "../src/messaging.ts";
import {
  WS_CLIENT_FRAME_TYPES,
  WS_PROTOCOL_VERSION,
  WS_RELATION_CHANGES,
  WS_REQUEST_CHANGES,
  WS_SERVER_ERROR_CODES,
  WS_SERVER_FRAME_TYPES,
} from "../src/ws.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const doc = JSON.parse(
  readFileSync(resolve(repoRoot, "docs/contract/vectors/ws-frames.json"), "utf8"),
);

const clientTypes = new Set(WS_CLIENT_FRAME_TYPES);
const serverTypes = new Set(WS_SERVER_FRAME_TYPES);

const fields = {
  auth: { direction: "client", required: ["accessToken"], optional: [] },
  ack: { direction: "client", required: ["ids"], optional: [] },
  resume: { direction: "client", required: ["afterSeq"], optional: ["limit"] },
  ping: { direction: "client", required: [], optional: [] },
  auth_ok: { direction: "server", required: ["accessExpiresAt"], optional: [] },
  message: {
    direction: "server",
    required: ["messageId", "serverSeq", "envelope", "receivedAt"],
    optional: [],
  },
  receipt: { direction: "server", required: ["messageId", "status"], optional: [] },
  request: { direction: "server", required: ["change", "pendingCount"], optional: [] },
  relation: { direction: "server", required: ["change", "blockedCount"], optional: [] },
  error: { direction: "server", required: ["code"], optional: ["message", "retryAfterMs", "requestId"] },
  resume_done: { direction: "server", required: ["lastSeq", "hasMore"], optional: [] },
  pong: { direction: "server", required: [], optional: [] },
};

let failed = false;
const seen = new Set();

function fail(name, message) {
  failed = true;
  console.error(`ws vector ${name}: ${message}`);
}

if (doc.version !== WS_PROTOCOL_VERSION) {
  fail("version", `expected ${WS_PROTOCOL_VERSION}, got ${doc.version}`);
}

for (const entry of doc.frames ?? []) {
  const name = entry.name ?? "<unnamed>";
  const frame = entry.frame ?? {};
  const type = frame.type;
  const spec = fields[type];
  if (!spec) {
    fail(name, `unknown type ${type}`);
    continue;
  }
  if (seen.has(type)) fail(name, `duplicate type ${type}`);
  seen.add(type);
  if (entry.direction !== spec.direction) {
    fail(name, `direction ${entry.direction}, expected ${spec.direction}`);
  }
  const inDirectionSet =
    spec.direction === "client" ? clientTypes.has(type) : serverTypes.has(type);
  if (!inDirectionSet) fail(name, `type ${type} not exported for ${spec.direction}`);
  if (frame.v !== WS_PROTOCOL_VERSION) {
    fail(name, `v ${frame.v}, expected ${WS_PROTOCOL_VERSION}`);
  }
  const data = frame.data ?? {};
  for (const key of spec.required) {
    if (!(key in data)) fail(name, `missing ${key}`);
  }
  for (const key of Object.keys(data)) {
    if (!spec.required.includes(key) && !spec.optional.includes(key)) {
      fail(name, `unexpected field ${key}`);
    }
  }
  if (type === "receipt" && !DELIVERY_STATUSES.includes(data.status)) {
    fail(name, `invalid status ${data.status}`);
  }
  if (type === "request" && !WS_REQUEST_CHANGES.includes(data.change)) {
    fail(name, `invalid change ${data.change}`);
  }
  if (type === "relation" && !WS_RELATION_CHANGES.includes(data.change)) {
    fail(name, `invalid change ${data.change}`);
  }
  if (type === "error") {
    if (!ERROR_CODES.includes(data.code)) fail(name, `invalid code ${data.code}`);
    if (!WS_SERVER_ERROR_CODES.includes(data.code)) {
      fail(name, `code ${data.code} is not server-sendable`);
    }
  }
}

for (const type of Object.keys(fields)) {
  if (!seen.has(type)) fail(type, "missing vector");
}

if (failed) process.exit(1);
console.log(
  `ws frames match: version ${WS_PROTOCOL_VERSION}, ${Object.keys(fields).length} types`,
);
