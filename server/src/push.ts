/**
 * S1 邮箱 DO best-effort 唤醒（冻结稿 §3.3：202 在 D1 提交后返回）。
 *
 * - 单条事件，不排队、不重试：DO 抛错/不可达只吞掉，不影响 202，也不回滚 D1；
 * - 离线补发、WS 帧、sync_pull 属 S0b，本函数只做唤醒；
 * - 事件字段仅 id/serverSeq/receivedAt 与是否请求消息，不含信封或地址原文以外的内容。
 */
import type { Mailbox } from "./mailbox";

export interface MailboxEvent {
  id: string;
  serverSeq: number;
  receivedAt: number;
  request: boolean;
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

export type MailboxNamespace = DurableObjectNamespace<Mailbox>;
