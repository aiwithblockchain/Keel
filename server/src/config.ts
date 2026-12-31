/**
 * 运行时配置（DRAFT）。
 *
 * 口径来源：docs/tech/requirements.md §2.4.6 —— 消息从**服务端接收时间**起最长保留 7 天；
 * 客户端 `exp` 只能缩短、不能延长。S5 用 `DEV_MESSAGE_TTL_SECONDS` 的短值验证 TTL，
 * 不真实等待 7 天。
 *
 * 契约冻结（S0a）后如调整 TTL 口径，只改本文件与 mailbox 的 expire_at 计算。
 */
import type { Mailbox } from "./mailbox";

/** 平台固定上限：7 天（秒）。 */
export const MAX_MESSAGE_TTL_SECONDS = 7 * 24 * 60 * 60; // 604800

/** 默认 TTL：与平台上限一致；本地/测试可通过 env 覆盖。 */
export const DEFAULT_MESSAGE_TTL_SECONDS = MAX_MESSAGE_TTL_SECONDS;

/** 请求（消息请求）默认 7 天过期；开发可用 `DEV_REQUEST_TTL_SECONDS` 缩短。 */
export const DEFAULT_REQUEST_TTL_SECONDS = MAX_MESSAGE_TTL_SECONDS;

/**
 * refresh 幂等窗 10 分钟（冻结稿 §4）。移动端 refresh 请求可能在锁屏/挂起期间
 * 丢失响应，前台恢复后的重放需要仍能拿回同一后继；窗长小于 access TTL（12 分钟），
 * 正常活跃轮换时旧 token 超过一代理应被识别为复用并吊销 family。
 */
export const REFRESH_IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

/** 挑战有效期：5 分钟（冻结稿 §3.4）。 */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** 限流窗口：固定 60 秒 / 自然小时（冻结稿 §3.2）。 */
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** 登录挑战：10 次/小时（IP + 地址，冻结稿 §3.2）。 */
export const CHALLENGE_RATE_LIMIT = 10;

/**
 * refresh 限流（按 IP，120 次/分钟）：容忍 NAT 后多设备与幂等重放突发，
 * 同时约束未知/伪造 token 的查询与 D1 成本；计数失败关闭。
 */
export const REFRESH_IP_RATE_LIMIT = 120;

/**
 * refresh 限流（按地址，30 次/分钟，计数 key 为地址 SHA-256，不存明文）：
 * 正常客户端约 12 分钟轮换一次（<1 次/分钟），并发 single-flight 与丢响应重放
 * 均有充足余量；429 在下一分钟窗口恢复。
 */
export const REFRESH_ADDRESS_RATE_LIMIT = 30;

/** 目录查询：60 次/小时（IP + 令牌，冻结稿 §3.2）。 */
export const DIRECTORY_RATE_LIMIT = 60;

/** 关系列表：120 次/小时（IP + 令牌，2A 配额余量，不并入目录配额）。 */
export const RELATIONS_RATE_LIMIT = 120;

/** 固定 60 秒窗口（消息发送维度，冻结稿 §3.2）。 */
export const RATE_LIMIT_MINUTE_WINDOW_MS = 60 * 1000;

/** 自然日窗口（UTC，冻结稿 §3.2 的每日配额）。 */
export const RATE_LIMIT_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 限流计数行保留期：2× 自然日窗口（48h），Cron 回收 `rate_counters` 用。
 * 必须 ≥ 自然日窗口：日配额行的 window_start 是当天 UTC 零点，
 * 保留期短于一天会把当天早先的计数当过期删掉、配额被重置。
 * 取 2 倍留出跨窗口与时钟偏差余量。
 */
export const RATE_COUNTER_RETENTION_MS = 2 * RATE_LIMIT_DAY_WINDOW_MS;

/** 已接受会话发送：全局发件人 60 条/分钟、2,000 条/天（冻结稿 §3.2）。 */
export const MESSAGE_SENDER_RATE_LIMIT = 60;
export const MESSAGE_SENDER_DAILY_RATE_LIMIT = 2000;

/** 收件箱入站：每收件人 300 条/分钟（冻结稿 §3.2）。 */
export const MESSAGE_RECIPIENT_RATE_LIMIT = 300;

/** 新请求发起：全局发件人 5 条/天、20 条/周（冻结稿 §3.2）。 */
export const REQUEST_SENDER_DAILY_LIMIT = 5;
export const REQUEST_SENDER_WEEKLY_LIMIT = 20;

/** 单收件人待处理请求上限：20 条（冻结稿 §3.2）。 */
export const PENDING_REQUESTS_PER_RECIPIENT = 20;

/** 固定 7 天窗口（周配额；按 epoch 对齐，契约允许自然/滑动窗口，S1 先固定窗）。 */
export const RATE_LIMIT_WEEK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** 首条陌生请求的密文上限：4 KiB（冻结稿 §1，requirements §2.4.4）。 */
export const FIRST_REQUEST_MAX_CT_BYTES = 4 * 1024;

/** WS 连接枢纽 DO 名称。升级时 Worker 尚不知道地址（token 只在首帧），
 * 因此物理连接先进入单一枢纽实例；鉴权后再按地址登记并路由推送。 */
export const WS_HUB_NAME = "ws-hub";

/** WS 首帧鉴权超时：5 秒（契约 §9）。 */
export const WS_AUTH_TIMEOUT_MS = 5_000;

/** WS 空闲：90 秒未收到 ping 以 1001 关闭（契约 §9）。 */
export const WS_IDLE_TIMEOUT_MS = 90_000;

/** 升级前按 IP 限流：10 次/分钟（S1b 阶段 2）。 */
export const WS_IP_RATE_LIMIT = 10;

/** auth 成功后按账号+IP 限流：10 次/分钟。 */
export const WS_AUTH_RATE_LIMIT = 10;

/** 每地址并发连接上限：3；超出按最近 ping 关最旧（1001）。 */
export const WS_MAX_CONNECTIONS = 3;

/** resume 每批上限：200 条 / 512 KiB（契约 §10）。 */
export const WS_RESUME_BATCH_LIMIT = 200;
export const WS_RESUME_BATCH_BYTES = 512 * 1024;

/** 每连接实时帧乱序缓冲上限；超过以 1013 关闭，客户端重连后 resume。 */
export const WS_ORDER_BUFFER_LIMIT = 256;

/** access 过期后的宽限：30 秒内仍可收帧，之后 4401（契约 §9）。 */
export const WS_ACCESS_GRACE_MS = 30_000;

/** ---------- S6 媒体（media-v3 契约，R2_MEDIA_PLAN.md） ---------- */

/** 明文计量上限：10 MB = 10,485,760 字节（requirements 媒体章节）。 */
export const MEDIA_MAX_PLAINTEXT_BYTES = 10 * 1024 * 1024;

/** 服务端密文上限：10 MiB + 128 KiB = 10,616,832 字节（契约定稿精确值）。 */
export const MEDIA_MAX_CIPHERTEXT_BYTES = 10_616_832;

/** 媒体 TTL：7 天（与消息一致；消息受理后自 received_at 起算）。 */
export const MEDIA_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** acked/expired tombstone 在 TTL 之外额外保留 7 天（最长 14 天）。 */
export const MEDIA_TOMBSTONE_EXTRA_MS = 7 * 24 * 60 * 60 * 1000;

/** 上传限流：30 次/分钟、100 次/天（日限 100 个/天；1 GiB/天由 100 × 单条密文上限自然封顶）。 */
export const MEDIA_UPLOAD_RATE_LIMIT = 30;
export const MEDIA_UPLOAD_DAILY_RATE_LIMIT = 100;

/** 签名（下载 URL）限流：60 次/分钟（初始值）。 */
export const MEDIA_SIGN_RATE_LIMIT = 60;

/** 举报限流：每举报人 10 次/分钟、50 次/天（`csam` 不受日限）。 */
export const REPORT_RATE_LIMIT = 10;
export const REPORT_DAILY_RATE_LIMIT = 50;

/** ---------- D31 推送（push-v1 草案） ---------- */

/** 设备推送注册/关闭限流：按地址 30 次/60 秒（含注册与关闭）。 */
export const PUSH_DEVICE_RATE_LIMIT = 30;

/** 举报请求体上限（仅 `{peer, category}`；留足余量）。 */
export const REPORT_JSON_BODY_LIMIT_BYTES = 160 * 1024;

/** 举报状态清理单轮批量：每批最多处理的地址数（D1 绑定参数余量内）。 */
export const REPORT_CLEANUP_BATCH = 90;

/** 举报状态/legacy R2 清理每日 cron（UTC 每日 03:17；需与 wrangler triggers 一致）。 */
export const REPORT_CLEANUP_CRON = "17 3 * * *";

/**
 * 举报自动处置（2026-12-25 举报简化）：按被举报地址累计**不同举报人**（reporter_hash
 * 去重）计数，4 个分类走同一路径：
 * - 达到 3 人 → 禁言 24h（`muted_until = now + REPORT_MUTE_MS`），禁言期内不延长；
 * - 禁言期内累计到 5 人 → 永久封禁（不可逆）；
 * - 禁言到期未达 5 人 → 清零该地址举报计数/处置行，重新开始计数。
 * 只限制外发（`POST /v1/messages`），对外统一返回通用限流错误。
 */
export const REPORT_MUTE_THRESHOLD = 3;
export const REPORT_BAN_THRESHOLD = 5;
export const REPORT_MUTE_MS = 24 * 60 * 60 * 1000;

/** 下载 URL 有效期：1 小时。 */
export const MEDIA_SIGN_TTL_MS = 60 * 60 * 1000;

/** 会员交易校验/恢复购买端点：每地址 10 次/分钟（Apple API 放大保护）。 */
export const MEMBERSHIP_VERIFY_RATE_LIMIT = 10;
/** 会员归属只读校验端点：每地址 10 次/分钟（参数校验后、Apple 查询前计数）。 */
export const MEMBERSHIP_OWNERSHIP_CHECK_RATE_LIMIT = 10;
/** 归属校验整批 Apple 只读查询共享总预算：10s（1–4 条并行，透传 deadline/AbortSignal）。 */
export const MEMBERSHIP_OWNERSHIP_CHECK_TIMEOUT_MS = 10_000;
/** appAccountToken 申领：每地址 10 次/分钟（幂等，正常每次安装只调一次）。 */
export const MEMBERSHIP_TOKEN_RATE_LIMIT = 10;

/** 会员强制默认值：生产开；本地/预发用 vars 覆盖为 false。 */
export const MEDIA_MEMBERSHIP_DEFAULT = true;

/** 客户端平台（`x-keel-platform`）；缺失/未知一律 `unknown`。 */
export type ClientPlatform = "ios" | "android" | "desktop" | "unknown";

const KNOWN_PLATFORMS = ["ios", "android", "desktop"] as const;
/** 平台头长度上限：超出即 unknown（防代理拼接/异常值）。 */
const PLATFORM_HEADER_MAX_CHARS = 16;

/**
 * 解析 `x-keel-platform`：大小写不敏感、去首尾空白；只精确匹配已知平台。
 * 多值（Headers.get 用 ", " 合并重复头）、逗号合并、超长、缺失、未知值 → `unknown`。
 */
export function parseClientPlatform(
  raw: string | null | undefined,
): ClientPlatform {
  if (raw === null || raw === undefined) return "unknown";
  const value = raw.trim().toLowerCase();
  if (value === "" || value.length > PLATFORM_HEADER_MAX_CHARS) return "unknown";
  if (value.includes(",")) return "unknown";
  for (const platform of KNOWN_PLATFORMS) {
    if (value === platform) return platform;
  }
  return "unknown";
}

interface MembershipPlatformScope {
  /** `all`：命中所有平台（含 unknown/缺失），不受平台头影响。 */
  all: boolean;
  platforms: ReadonlySet<ClientPlatform>;
}

const NO_PLATFORMS: MembershipPlatformScope = { all: false, platforms: new Set() };
/** 每个 isolate 对同一非法配置值只告警一次；告警不打印原始值。 */
const PLATFORM_WARNED = new Set<string>();

function warnInvalidPlatforms(raw: string | undefined, reason: string): void {
  const key = raw ?? "(unset)";
  if (PLATFORM_WARNED.has(key)) return;
  PLATFORM_WARNED.add(key);
  console.warn(`[keel-server] MEDIA_MEMBERSHIP_PLATFORMS invalid (${reason}); membership enforcement disabled`);
}

/**
 * 解析 `MEDIA_MEMBERSHIP_PLATFORMS`：小写逗号分隔枚举（`ios` / `ios,android` /
 * `all`，允许空白）。未设置（undefined）与空串同义；非法/空值 → 不判定任何平台
 * 并告警（宁可暂时不强制，也不能因拼写错误打死媒体发送）。
 */
function parseMembershipPlatforms(
  raw: string | undefined,
): MembershipPlatformScope {
  const text = raw?.trim().toLowerCase() ?? "";
  if (text === "") {
    warnInvalidPlatforms(raw, "empty");
    return NO_PLATFORMS;
  }
  const parts = text.split(",").map((part) => part.trim());
  if (parts.some((part) => part === "")) {
    warnInvalidPlatforms(raw, "empty entry");
    return NO_PLATFORMS;
  }
  if (parts.length === 1 && parts[0] === "all") {
    return { all: true, platforms: new Set(KNOWN_PLATFORMS) };
  }
  const platforms = new Set<ClientPlatform>();
  for (const part of parts) {
    if (!(KNOWN_PLATFORMS as readonly string[]).includes(part)) {
      warnInvalidPlatforms(raw, "unknown entry");
      return NO_PLATFORMS;
    }
    platforms.add(part as ClientPlatform);
  }
  return { all: false, platforms };
}

/**
 * 媒体会员门禁是否对该平台生效。
 *
 * `enforced = (MEDIA_MEMBERSHIP_ENFORCED !== "false") && platformAllowed(platform)`；
 * `MEDIA_MEMBERSHIP_ENFORCED` 是 kill switch，`MEDIA_MEMBERSHIP_PLATFORMS` 只决定
 * 平台集合（`all` 含 unknown/缺失；`ios` 时缺头/未知放行）。
 */
export function mediaMembershipEnforcedFor(
  env: Pick<Env, "MEDIA_MEMBERSHIP_ENFORCED" | "MEDIA_MEMBERSHIP_PLATFORMS">,
  platform: ClientPlatform,
): boolean {
  if (!mediaMembershipEnforced(env)) return false;
  const scope = parseMembershipPlatforms(env.MEDIA_MEMBERSHIP_PLATFORMS);
  if (scope.all) return true;
  return scope.platforms.has(platform);
}

/** 账号删除限流：每地址 10 次/分钟（与举报同量级初始值）。 */
export const ACCOUNT_DELETE_RATE_LIMIT = 10;

/** 单轮 cron 处理的删除任务数。 */
export const ACCOUNT_DELETE_JOB_BATCH = 10;

/** 账号删除 running 租约：15 分钟（> cron 间隔；过期由 cron 回收为 pending）。 */
export const ACCOUNT_DELETE_LEASE_MS = 15 * 60 * 1000;

/** done/failed 删除回执保留期：30 天（自完成/更新时间起算，契约 §2.2/§3；active 永不按龄清理）。 */
export const ACCOUNT_DELETE_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 账号删除状态查询限流：120 次/分钟/IP（契约 §3）。 */
export const ACCOUNT_DELETE_STATUS_RATE_LIMIT = 120;

/**
 * 已消费 challenge / 过期 access token 的保留期（24h，契约已定值）。
 * 只用于幂等判定与排障，不是安全依赖：记录不存在时一律拒绝。
 */
export const AUTH_RECORD_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface Env {
  /** D1：目录、会员、删除任务（见 migrations/0001_init.sql）。 */
  DB: D1Database;
  /** 每个收件人一个 Mailbox Durable Object；`idFromName(address)`。 */
  MAILBOX: DurableObjectNamespace<Mailbox>;
  /**
   * 开发用消息 TTL 覆盖（秒，字符串来自 wrangler vars / .dev.vars）。
   * 只缩短、不延长 7 天上限。
   */
  DEV_MESSAGE_TTL_SECONDS?: string;
  /**
   * 仅本地/测试覆盖：设为显式 `"false"` 时受理 POST /v1/account/delete 后
   * 不通过 ctx.waitUntil 立即推进（仍由 cron 兜底）；未设置/其余值一律启用。
   */
  ACCOUNT_DELETE_EAGER_KICK?: string;
  /** 开发用请求 TTL 覆盖（秒）；独立于消息 TTL（冻结稿 §3.5）。 */
  DEV_REQUEST_TTL_SECONDS?: string;
  /**
   * WS 升级前按 IP 限流的覆盖值（正整数，字符串来自 wrangler vars / .dev.vars）。
   * 未设置/非法时回退 `WS_IP_RATE_LIMIT`（10）。
   */
  WS_IP_RATE_LIMIT?: string;
  /**
   * refresh 后继 token 加密 key（32B base64url）。
   *
   * 仅 `refresh_rotations.new_token_ct` 的 AES-GCM 加解密使用；本地 `.dev.vars`、
   * 生产用 `wrangler secret put`。缺失时 refresh 端点失败关闭（500 `internal`）。
   */
  REFRESH_SEAL_KEY?: string;
  /** R2：媒体密文对象（key `m/<mediaId>`，只存不透明字节）。 */
  MEDIA: R2Bucket;
  /**
   * 会员强制开关（字符串 "true"/"false"），kill switch。
   * 未设置按 `MEDIA_MEMBERSHIP_DEFAULT`；只有显式 "false" 关闭。
   */
  MEDIA_MEMBERSHIP_ENFORCED?: string;
  /**
   * 会员门禁生效的平台集合：小写逗号枚举（`ios` / `ios,android` / `all`）。
   * 未设置/非法 → 不判定任何平台（告警）；`all` 含 unknown/缺失。
   */
  MEDIA_MEMBERSHIP_PLATFORMS?: string;
  /**
   * 媒体下载 URL 签名 key（32B base64url，`wrangler secret put`）。
   * 缺失/非 32B 时签名端点失败关闭（500 `internal`）。
   */
  MEDIA_URL_SIGNING_KEY?: string;
  /** 轮换用的下一把 key（可空；双 key 重叠 ≥1h，kid 区分）。 */
  MEDIA_URL_SIGNING_KEY_NEXT?: string;
  /**
   * 举报人地址哈希 key（32B base64url，`wrangler secret put`）。
   * 只用于 `reports.reporter_hash` 的 HMAC-SHA256；缺失/非法时举报端点失败关闭（500）。
   */
  REPORT_HASH_SECRET?: string;
  /** App Store Connect API key id（vars）；缺失时会员校验端点失败关闭（503）。 */
  APPSTORE_KEY_ID?: string;
  /** App Store Connect issuer id（vars）。 */
  APPSTORE_ISSUER_ID?: string;
  /** 应用 bundle id（vars），用于 JWT `bid` 与交易 bundleId 校验。 */
  APPSTORE_BUNDLE_ID?: string;
  /** App Apple ID（数字，ASSN 生产通知校验用；P3 起使用）。 */
  APPSTORE_APP_APPLE_ID?: string;
  /**
   * App Store Connect API 私钥（.p8，PKCS8；`wrangler secret put`）。
   * 用于 App Store Server API 的 ES256 JWT；缺失/非法时失败关闭（503）。
   */
  APPSTORE_API_KEY?: string;
  /** APNs Auth Key `.p8` PEM（PKCS8；`wrangler secret put`）。缺失时跳过 APNs 投递并告警。 */
  APNS_P8?: string;
  /** APNs Key ID（vars），JWT `kid`。 */
  APNS_KEY_ID?: string;
  /** Apple Team ID（vars），JWT `iss`。 */
  APNS_TEAM_ID?: string;
  /** App Bundle ID（vars），`apns-topic`。 */
  APNS_TOPIC?: string;
  /** 仅 `sandbox` 或 `production`（vars；staging=sandbox、production=production）。 */
  APNS_ENVIRONMENT?: string;
  /** Firebase/Google Cloud 项目 ID（vars）。 */
  FCM_PROJECT_ID?: string;
  /** FCM 服务账号 client_email（vars）。 */
  FCM_CLIENT_EMAIL?: string;
  /** FCM 服务账号私钥 PEM（RS256；`wrangler secret put`）。缺失时跳过 FCM 投递并告警。 */
  FCM_PRIVATE_KEY?: string;
}

/** 解析开发 TTL：未设置/非法/<=0 回退默认；大于 7 天钳到 7 天。 */
function parseTtlSeconds(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(parsed), MAX_MESSAGE_TTL_SECONDS);
}

export function messageTtlSeconds(
  env: Pick<Env, "DEV_MESSAGE_TTL_SECONDS">,
): number {
  return parseTtlSeconds(env.DEV_MESSAGE_TTL_SECONDS, DEFAULT_MESSAGE_TTL_SECONDS);
}

export function requestTtlSeconds(
  env: Pick<Env, "DEV_REQUEST_TTL_SECONDS">,
): number {
  return parseTtlSeconds(env.DEV_REQUEST_TTL_SECONDS, DEFAULT_REQUEST_TTL_SECONDS);
}

/**
 * 会员强制开关：未设置/空按 `MEDIA_MEMBERSHIP_DEFAULT`（开）；只有显式
 * `"false"`（忽略大小写与空白）关闭；其余任何值一律视为开启（失败关闭）。
 * 只作用于上传入口；sign/ack 只做 owner/recipient 归属鉴权。
 */
export function mediaMembershipEnforced(
  env: Pick<Env, "MEDIA_MEMBERSHIP_ENFORCED">,
): boolean {
  const raw = env.MEDIA_MEMBERSHIP_ENFORCED?.trim().toLowerCase();
  if (raw === undefined || raw === "") {
    return MEDIA_MEMBERSHIP_DEFAULT;
  }
  return raw !== "false";
}

/**
 * WS 升级前按 IP 限流次数：`WS_IP_RATE_LIMIT` 环境变量为正整数时覆盖默认 10；
 * 未设置/空/非数字/≤0/非整数一律回退默认（失败关闭到默认，不抛错）。
 */
export function wsIpRateLimit(
  env: Pick<Env, "WS_IP_RATE_LIMIT">,
): number {
  const raw = env.WS_IP_RATE_LIMIT?.trim();
  if (raw === undefined || raw === "" || !/^\d+$/.test(raw)) {
    return WS_IP_RATE_LIMIT;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return WS_IP_RATE_LIMIT;
  }
  return parsed;
}

/**
 * 信封过期时间：`expireAt = receivedAt + ttl`（冻结稿 §3）。
 *
 * DRAFT（待架构师答复缺口 #1）：requirements §2.4.3 还写过
 * `min(received_at + 7d, received_at + 客户端 exp)`，但客户端 `exp` 在内层
 * E2E payload 中，服务端不可见；冻结稿 §3 明确服务端只认 `receivedAt`、
 * 客户端 `exp` 只在客户端本地生效。答复前**不实现** min(exp) 逻辑。
 */
export function expireAt(
  receivedAtMs: number,
  ttlSeconds: number = DEFAULT_MESSAGE_TTL_SECONDS,
): number {
  return receivedAtMs + ttlSeconds * 1000;
}
