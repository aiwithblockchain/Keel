/**
 * Worker fetch 路由（手写，不引入框架）。
 *
 * 端点与鉴权逐条对齐 `docs/contract/messaging-v1-draft.md` §1（S0a 冻结）。
 *
 * 统一行为：
 * - access 路由缺少/过期/无效 token → 401 统一错误体
 * - 未知路径 → 404 统一错误体
 * - 路径存在但方法不匹配 → 405 统一错误体 + `Allow` 头
 * - WS 非 Upgrade 请求 → 426 统一错误体
 * - 所有错误码限定在冻结稿 §2 码表内（无 501）
 */
import { handleAck } from "./ack";
import { handleChallenge, handleRefresh, handleVerify, resolveAccessToken } from "./auth";
import type { AccessContext } from "./auth";
import { AUTH_RECORD_RETENTION_MS } from "./config";
import type { Env } from "./config";
import { handleDirectory } from "./directory";
import {
  errorResponse,
  methodNotAllowed,
  notFound,
  upgradeRequired,
} from "./errors";
import { handleSendMessage } from "./messages";
import {
  handleAcceptRequest,
  handleBlock,
  handleListBlocks,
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
  /** access 路由由 `resolveAccessToken` 注入。 */
  auth?: AccessContext;
}

type Handler = (context: RouteContext) => Response | Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  /** 冻结稿 §1：除 auth 三条外均要求 access token。 */
  requiresAccess: boolean;
  handler: Handler;
}

const routes: Route[] = [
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
    handler: ({ request, env, auth }) => handleSendMessage(request, env, auth!),
  },
  {
    method: "GET",
    pattern: /^\/v1\/ws$/,
    requiresAccess: true,
    handler: ({ request }) => {
      const upgrade = request.headers.get("upgrade");
      if (upgrade?.toLowerCase() !== "websocket") {
        throw upgradeRequired();
      }
      // 冻结稿 §1：S1 只做握手桩——可升级后不发帧，立即以 1013 关闭；
      // 帧协议（握手、帧类型、心跳/关闭码、补发）待 S0b 冻结。
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.close(1013, "S0b frames pending");
      return new Response(null, { status: 101, webSocket: client });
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
    ? await resolveAccessToken(request, env)
    : undefined;

  return route.handler({
    request,
    env,
    ctx,
    params: extractParams(route, pathname),
    auth,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // DRAFT：requestId 用 UUID v4，仅排障用、不含用户信息；格式待架构师确认。
    const requestId = crypto.randomUUID();
    try {
      return await dispatch(request, env, ctx);
    } catch (error) {
      // 统一错误体；未知错误 500 且不泄露细节。
      return errorResponse(error, requestId);
    }
  },

  /**
   * Cron 兜底清理（读时也会清理）：
   * - 超过 30s 幂等窗的 refresh 轮换记录；
   * - 已过 `expire_at` 的消息，按批删除（每批 500 行，单次最多 10 批）。
   */
  async scheduled(
    _event: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const now = Date.now();
    await env.DB.prepare(
      "DELETE FROM refresh_rotations WHERE idem_until <= ?",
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
  },
} satisfies ExportedHandler<Env>;
