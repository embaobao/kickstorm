import { randomBytes, timingSafeEqual } from 'node:crypto';

export const ADMIN_TOKEN_ENV = 'KICKSTORM_ADMIN_TOKEN';

export interface AdminAuth {
  readonly token: string;
  /** true 表示令牌来自 KICKSTORM_ADMIN_TOKEN（重启后不变）；false 表示本次启动随机生成 */
  readonly configured: boolean;
  isAdminToken(candidate: string | null | undefined): boolean;
  isAdminRequest(req: Request): boolean;
  /** 管理员请求返回 null，否则返回 403 响应 */
  requireAdmin(req: Request): Response | null;
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get('authorization')?.trim() ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

function tokensMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // 长度不同直接判否（长度不是秘密）；等长才做恒定时间比较，防止逐字节计时探测
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * 超级管理员鉴权（REST 与 MCP 共用同一套令牌）：
 * - 令牌优先取 overrideToken（测试注入）或 KICKSTORM_ADMIN_TOKEN；都没有时每次启动随机生成，由启动日志打印给房主
 * - 请求头 `Authorization: Bearer <token>` 通过即视为超级管理员
 */
export function loadAdminAuth(overrideToken?: string): AdminAuth {
  const fromEnv = (overrideToken ?? process.env[ADMIN_TOKEN_ENV] ?? '').trim();
  const token = fromEnv || randomBytes(16).toString('hex');
  return {
    token,
    configured: fromEnv.length > 0,
    isAdminToken(candidate) {
      return typeof candidate === 'string' && candidate.length > 0 && tokensMatch(candidate, token);
    },
    isAdminRequest(req) {
      return this.isAdminToken(bearerToken(req));
    },
    requireAdmin(req) {
      if (this.isAdminRequest(req)) return null;
      return Response.json(
        {
          error: 'ADMIN_REQUIRED',
          message: `需要超级管理员令牌：请求头 Authorization: Bearer <${ADMIN_TOKEN_ENV}>`,
        },
        { status: 403 },
      );
    },
  };
}
