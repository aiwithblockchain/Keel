/**
 * S1/S1b 邮箱 DO best-effort 推送（冻结稿 §3.3：202 在 D1 提交后返回）。
 *
 * - 单条事件，不排队、不重试：DO 抛错/不可达只吞掉，不影响 202，也不回滚 D1；
 * - 离线补发、sync_pull 属后续阶段；WS 实时帧由 Mailbox 枢纽在鉴权后投递；
 * - `message` 帧需要同一信封字节串，因此事件携带 `sender/to/envelope`（base64url）；
 *   只走 DO RPC，不写日志。
 */
import type { Env } from "./config";
import type { Mailbox } from "./mailbox";
import type { DeliveryStatus } from "./receipts";
import type { WsRelationChange, WsRequestChange } from "./ws-frames";

export interface MailboxEvent {
  id: string;
  serverSeq: number;
  receivedAt: number;
  request: boolean;
  sender: string;
  to: string;
  envelope: string;
}

/** 结构化的命名空间最小面，便于单测注入假实现。 */
export interface MailboxNamespaceLike {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): {
    notify(event: MailboxEvent): Promise<unknown>;
  };
}

/**
 * 投递一次唤醒；返回是否成功，绝不抛错。
 */
export async function deliverMailboxEvent(
  namespace: MailboxNamespaceLike,
  address: string,
  event: MailboxEvent,
): Promise<boolean> {
  try {
    const stub = namespace.get(namespace.idFromName(address));
    await stub.notify(event);
    return true;
  } catch {
    // best-effort：推送失败不重试、不影响已提交的 D1 行。
    return false;
  }
}

/** 请求状态变更 → 接收方 `request{change,pendingCount}`（best-effort）。 */
export async function pushRequestChange(
  env: Env,
  address: string,
  change: WsRequestChange,
): Promise<void> {
  try {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM requests
        WHERE to_address = ? AND state = 'requested' AND expires_at > ?`,
    )
      .bind(address, Date.now())
      .first<{ count: number }>();
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    await stub.pushRequest(address, change, row?.count ?? 0);
  } catch {
    // best-effort：不响应 WS 失败，不影响 HTTP 结果。
  }
}

/** 拉黑状态变更 → 操作方 `relation{change,blockedCount}`（绝不发被拉黑方）。 */
export async function pushRelationChange(
  env: Env,
  address: string,
  change: WsRelationChange,
): Promise<void> {
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM blocks WHERE blocker = ? AND unblocked_at IS NULL",
    )
      .bind(address)
      .first<{ count: number }>();
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    await stub.pushRelation(address, change, row?.count ?? 0);
  } catch {
    // best-effort。
  }
}

/** 发送方回执 → `receipt{messageId,status}`（best-effort，只投给发送方地址）。 */
export async function pushReceiptChange(
  env: Env,
  sender: string,
  messageId: string,
  status: DeliveryStatus,
): Promise<void> {
  try {
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(sender));
    await stub.pushReceipt(sender, messageId, status);
  } catch {
    // best-effort。
  }
}

/**
 * 批量发送方回执：按 sender 分组，每个地址一次 RPC（best-effort）。
 * 逐条投递、到达顺序不保证；客户端按 messageId 幂等。
 */
export async function pushReceiptBatch(
  env: Env,
  entries: ReadonlyArray<{ sender: string; id: string; status: DeliveryStatus }>,
): Promise<void> {
  const bySender = new Map<
    string,
    Array<{ id: string; status: DeliveryStatus }>
  >();
  for (const entry of entries) {
    const list = bySender.get(entry.sender);
    if (list === undefined) {
      bySender.set(entry.sender, [{ id: entry.id, status: entry.status }]);
    } else {
      list.push({ id: entry.id, status: entry.status });
    }
  }
  await Promise.all(
    [...bySender].map(async ([sender, receipts]) => {
      try {
        const stub = env.MAILBOX.get(env.MAILBOX.idFromName(sender));
        await stub.pushReceipts(sender, receipts);
      } catch {
        // best-effort：单地址失败不影响其他地址与后续删除。
      }
    }),
  );
}

export type MailboxNamespace = DurableObjectNamespace<Mailbox>;
