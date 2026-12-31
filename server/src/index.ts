/**
 * Worker fetch 路由（手写，不引入框架）。
 *
 * 端点与鉴权逐条对齐 `docs/contract/messaging-v1-draft.md` §1（S0a 冻结）。
 *
 * 统一行为：
 * - access 路由缺少/过期/无效 token → 401 统一错误体
 * - 未知路径 → 404 统一错误体
 * - 路径存在但方法不匹配 → 405 统一错误体 + `Allow` 头
 * - WS 非 Upgrade 请求 → 426 统一错误体；升级前按 IP 限流
 * - 错误码以冻结稿 §2 码表为主；媒体/会员扩展码单列（`media_expired`、
 *   `invalid_transaction`、`membership_conflict`、`appstore_unavailable`）
 */
import { handleAck } from "./ack";
import { handleAccountDelete, handleAccountDeleteStatus } from "./account-delete";
import { runAccountDeletionJobs } from "./account-delete-worker";
import { handleChallenge, handleRefresh, handleVerify, resolveAccessToken, resolveLatestAccessToken } from "./auth";
import type { AccessContext } from "./auth";
import {
  AUTH_RECORD_RETENTION_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  REPORT_CLEANUP_CRON,
  WS_HUB_NAME,
  wsIpRateLimit,
} from "./config";
import type { Env } from "./config";
import { handleDirectory } from "./directory";
import {
  errorResponse,
  methodNotAllowed,
  notFound,
  upgradeRequired,
} from "./errors";
import { handleMediaAck } from "./media-ack";
import { cleanupExpiredMedia, purgeMediaTombstones } from "./media-cleanup";
import { handleMediaUpload } from "./media";
import { handleMediaDownload, handleMediaSign } from "./media-sign";
import { handleSendMessage } from "./messages";
import {
  cleanupAppStoreNotifications,
  handleAppStoreWebhook,
} from "./appstore-notifications";
import {
  handleCheckAppStoreOwnership,
  handleGetAppAccountToken,
  handleGetMembership,
  handleSubmitAppStoreTransaction,
} from "./membership";
import { pushReceiptBatch } from "./push";
import { handleRegisterPushDevice } from "./push-devices";
import { cleanupRateCounters, clientIp, enforceRateLimit } from "./ratelimit";
import {
  expiredMessagesReceiptsStatement,
  expiredRequestsReceiptsStatement,
  handleMessageStatus,
} from "./receipts";
import { handleReport } from "./reports";
import { cleanupReportState } from "./enforcement";
import {
  handleAcceptRequest,
  handleBlock,
  handleListBlocks,
  handleListRelations,
  handleListRequests,
  handleRejectRequest,
  handleUnblock,
} from "./relationships";

// Durable Object 类必须从 Worker 入口导出，供 wrangler 绑定 MAILBOX。
export { Mailbox } from "./mailbox";

interface RouteContext {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  params: Record<string, string>;
  requestId: string;
  /** access 路由由 `resolveAccessToken` 注入。 */
  auth?: AccessContext;
}

type Handler = (context: RouteContext) => Response | Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  /** 冻结稿 §1：除公开路由（auth 三条、`/m/*`、`/v1/ws`、`/v1/health`）外均要求 access token。 */
  requiresAccess: boolean;
  /** D31：仅接受该地址当前最新签发的 access token（旧 access 401）。 */
  latestAccess?: boolean;
  /**
   * membership submit / push 路由：pending/running 删除期间放行到 handler，
   * 由 handler 返回 409 conflict（其余 access 路由由 resolveAccessToken 返回 401）。
   */
  allowDeleting?: boolean;
  handler: Handler;
}

/**
 * 网络授权引导探针（问题 11）：未登录可访问、不读写 D1/R2、不含版本/环境信息。
 * `HEAD` 只回头部，供客户端低成本探测连通性。
 */
function healthResponse(headOnly: boolean): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  return new Response(headOnly ? null : '{"ok":true}', { status: 200, headers });
}

const routes: Route[] = [
  {
    method: "GET",
    pattern: /^\/v1\/health$/,
    requiresAccess: false,
    handler: () => healthResponse(false),
  },
  {
    method: "HEAD",
    pattern: /^\/v1\/health$/,
    requiresAccess: false,
    handler: () => healthResponse(true),
  },
  {
    method: "POST",
    pattern: /^\/v1\/auth\/challenge$/,
    requiresAccess: false,
    handler: ({ request, env }) => handleChallenge(request, env),
  },
  {
    method: "POST",
    pattern: /^\/v1\/auth\/verify$/,
    requiresAccess: false,
    handler: ({ request, env }) => handleVerify(request, env),
  },
  {
    method: "POST",
    pattern: /^\/v1\/auth\/refresh$/,
    requiresAccess: false,
    handler: ({ request, env }) => handleRefresh(request, env),
  },
  {
    method: "GET",
    pattern: /^\/v1\/directory\/(?<addr>[^/]+)$/,
    requiresAccess: true,
    handler: ({ request, env, params, auth }) =>
      handleDirectory(request, params.addr ?? "", env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/messages$/,
    requiresAccess: true,
    handler: ({ request, env, ctx, auth }) =>
      handleSendMessage(request, env, auth!, ctx),
  },
  {
    method: "POST",
    pattern: /^\/v1\/messages\/status$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleMessageStatus(request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/media$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleMediaUpload(request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/media\/(?<mediaId>[^/]+)\/sign$/,
    requiresAccess: true,
    handler: ({ request, env, params, auth }) =>
      handleMediaSign(params.mediaId ?? "", request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/media\/ack$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleMediaAck(request, env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/m\/(?<key>[^/]+)$/,
    // 下载只用签名 URL 鉴权，不要求 access token。
    requiresAccess: false,
    handler: ({ request, env, params }) =>
      handleMediaDownload(params.key ?? "", request, env),
  },
  {
    method: "GET",
    pattern: /^\/v1\/ws$/,
    // access token 只在客户端首帧 `auth` 出现；Worker 只做升级前 IP 限流。
    requiresAccess: false,
    handler: async ({ request, env, requestId }) => {
      const upgrade = request.headers.get("upgrade");
      if (upgrade?.toLowerCase() !== "websocket") {
        throw upgradeRequired();
      }
      const ip = clientIp(request);
      await enforceRateLimit(
        env,
        "ws_upgrade_ip",
        ip,
        wsIpRateLimit(env),
        RATE_LIMIT_MINUTE_WINDOW_MS,
      );

      const headers = new Headers(request.headers);
      headers.set("x-keel-client-ip", ip);
      headers.set("x-keel-request-id", requestId);
      const forwarded = new Request(request, { headers });
      const hub = env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
      return hub.fetch(forwarded);
    },
  },
  {
    method: "POST",
    pattern: /^\/v1\/ack$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleAck(request, env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/v1\/requests$/,
    requiresAccess: true,
    handler: ({ env, auth }) => handleListRequests(env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/v1\/relations$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleListRelations(request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/requests\/(?<peer>[^/]+)\/accept$/,
    requiresAccess: true,
    handler: ({ env, params, auth }) =>
      handleAcceptRequest(params.peer ?? "", env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/requests\/(?<peer>[^/]+)\/reject$/,
    requiresAccess: true,
    handler: ({ env, params, auth }) =>
      handleRejectRequest(params.peer ?? "", env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/block\/(?<peer>[^/]+)$/,
    requiresAccess: true,
    handler: ({ env, params, auth }) => handleBlock(params.peer ?? "", env, auth!),
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/block\/(?<peer>[^/]+)$/,
    requiresAccess: true,
    handler: ({ env, params, auth }) =>
      handleUnblock(params.peer ?? "", env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/v1\/block$/,
    requiresAccess: true,
    handler: ({ env, auth }) => handleListBlocks(env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/report$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) => handleReport(request, env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/v1\/membership$/,
    requiresAccess: true,
    handler: ({ env, auth }) => handleGetMembership(env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/membership\/appstore$/,
    requiresAccess: true,
    allowDeleting: true,
    handler: ({ request, env, auth }) =>
      handleSubmitAppStoreTransaction(request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/membership\/appstore\/ownership-check$/,
    requiresAccess: true,
    handler: ({ request, env, auth }) =>
      handleCheckAppStoreOwnership(request, env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/membership\/app-account-token$/,
    requiresAccess: true,
    handler: ({ env, auth }) => handleGetAppAccountToken(env, auth!),
  },
  {
    method: "POST",
    pattern: /^\/v1\/webhooks\/appstore$/,
    requiresAccess: false,
    handler: ({ request, env }) => handleAppStoreWebhook(request, env),
  },
  {
    method: "POST",
    pattern: /^\/v1\/account\/delete$/,
    requiresAccess: true,
    handler: ({ request, env, ctx, auth }) =>
      handleAccountDelete(request, env, auth!, ctx),
  },
  {
    method: "POST",
    pattern: /^\/v1\/account\/delete\/status$/,
    requiresAccess: false,
    handler: ({ request, env }) => handleAccountDeleteStatus(request, env),
  },
  {
    method: "POST",
    pattern: /^\/v1\/devices\/push$/,
    requiresAccess: true,
    latestAccess: true,
    allowDeleting: true,
    handler: ({ request, env, auth }) => handleRegisterPushDevice(request, env, auth!),
  },
];

function extractParams(route: Route, pathname: string): Record<string, string> {
  const match = route.pattern.exec(pathname);
  const params: Record<string, string> = {};
  if (match?.groups) {
    for (const [key, value] of Object.entries(match.groups)) {
      if (value !== undefined) params[key] = value;
    }
  }
  return params;
}

async function dispatch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  requestId: string,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const pathMatches = routes.filter((route) => route.pattern.test(pathname));

  if (pathMatches.length === 0) {
    throw notFound();
  }

  const route = pathMatches.find((candidate) => candidate.method === request.method);
  if (route === undefined) {
    throw methodNotAllowed(pathMatches.map((candidate) => candidate.method));
  }

  const auth = route.requiresAccess
    ? await (route.latestAccess === true
        ? resolveLatestAccessToken(request, env, {
            allowDeleting: route.allowDeleting === true,
          })
        : resolveAccessToken(request, env, {
            allowDeleting: route.allowDeleting === true,
          }))
    : undefined;

  return route.handler({
    request,
    env,
    ctx,
    params: extractParams(route, pathname),
    requestId,
    auth,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // DRAFT：requestId 用 UUID v4，仅排障用、不含用户信息；格式待架构师确认。
    const requestId = crypto.randomUUID();
    try {
      return await dispatch(request, env, ctx, requestId);
    } catch (error) {
      // 统一错误体；未知错误 500 且不泄露细节。
      return errorResponse(error, requestId);
    }
  },

  /**
   * Cron 兜底清理（读时也会清理）：
   * - 超过 10 分钟幂等窗的 refresh 轮换记录；
   * - 已过 `expire_at` 的消息，按批删除（每批 500 行，单次最多 10 批）。
   */
  async scheduled(
    event: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const now = Date.now();
    await env.DB.prepare(
      "DELETE FROM refresh_rotations WHERE idem_until <= ?",
    )
      .bind(now)
      .run();

    // 回执先于删行：过期未处理请求/消息在删除前落 `expired` 终态（幂等，已终态不覆盖）。
    // RETURNING 只回本次真正插入的行，据此向发送方 best-effort 推 `receipt{expired}`。
    const receiptResults = await env.DB.batch([
      expiredRequestsReceiptsStatement(env, now),
      expiredMessagesReceiptsStatement(env, now),
    ]);
    const expiredEntries: Array<{ sender: string; id: string }> = [];
    for (const result of receiptResults) {
      for (const row of result.results) {
        const { sender, id } = row as { sender?: unknown; id?: unknown };
        if (typeof sender === "string" && typeof id === "string") {
          expiredEntries.push({ sender, id });
        }
      }
    }
    await pushReceiptBatch(
      env,
      expiredEntries.map((entry) => ({ ...entry, status: "expired" as const })),
    );

    // 账本保留期（≥7 天）结束后回收；仍存在消息行的 `(sender,id)` 先保留，
    // 避免与同界的 TTL 删除同轮命中时把 delivered 删掉或翻转成 expired。
    // 该顺序在消息删除之前执行，下一轮 Cron 再回收已无消息行的旧账本。
    await env.DB.prepare(
      `DELETE FROM message_receipts
        WHERE retain_until < ?
          AND NOT EXISTS (
            SELECT 1 FROM messages m
             WHERE m.sender = message_receipts.sender
               AND m.id = message_receipts.id
          )`,
    )
      .bind(now)
      .run();

    for (let batch = 0; batch < 10; batch += 1) {
      const result = await env.DB.prepare(
        `DELETE FROM messages
          WHERE rowid IN (
            SELECT rowid FROM messages WHERE expire_at <= ? LIMIT ?
          )`,
      )
        .bind(now, 500)
        .run();
      if ((result.meta.changes ?? 0) < 500) break;
    }

    // 过期未处理的消息请求：先删请求消息，再删请求行。
    await env.DB.prepare(
      `DELETE FROM messages
        WHERE EXISTS (
          SELECT 1 FROM requests r
           WHERE r.from_address = messages.sender
             AND r.to_address = messages.recipient
             AND r.message_id = messages.id
             AND r.state = 'requested' AND r.expires_at <= ?
        )`,
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "DELETE FROM requests WHERE state = 'requested' AND expires_at <= ?",
    )
      .bind(now)
      .run();

    // S6 媒体：过期对象删 R2、行保留并置 expired；tombstone 到期后再删行与 tombstone。
    await cleanupExpiredMedia(env, now);
    await purgeMediaTombstones(env, now);

    // 举报状态清理（单一每日入口）：仅每日 cron 触发，5 分钟任务不跑。
    // 过期 muted 的 reports + enforcement 清零；旧 R2 `reports/` 证据对象分批删至空；
    // banned 与未达阈值地址保留。失败只记日志，不影响后续账号删除/鉴权清理。
    if (event.cron === REPORT_CLEANUP_CRON) {
      try {
        await cleanupReportState(env, now);
      } catch (error) {
        console.error("report state cleanup failed", error);
      }
    }

    // 账号删除任务：执行到期 pending、回收过期租约，并清理超过 30 天的 done/failed 回执（active 永不按龄清理）。
    await runAccountDeletionJobs(env, now);

    // 契约定值：已消费 challenge 与过期 access token 保留 24h 后清理。
    const authCutoff = now - AUTH_RECORD_RETENTION_MS;
    await env.DB.prepare(
      "DELETE FROM challenges WHERE consumed_at IS NOT NULL AND consumed_at <= ?",
    )
      .bind(authCutoff)
      .run();
    await env.DB.prepare(
      "DELETE FROM access_tokens WHERE expires_at <= ?",
    )
      .bind(authCutoff)
      .run();

    // 限流计数行回收；失败只记日志，不影响其它定时任务。
    try {
      await cleanupRateCounters(env, now);
    } catch (error) {
      console.error("rate counter cleanup failed", error);
    }

    // App Store 通知保留 180 天；独立 try/catch，不阻塞既有清理。
    try {
      await cleanupAppStoreNotifications(env, now);
    } catch (error) {
      console.error("appstore notification cleanup failed", error);
    }
  },
} satisfies ExportedHandler<Env>;
