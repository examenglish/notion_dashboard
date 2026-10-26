import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionCookieValue } from "@/lib/session";
import { ssoConfig } from "@/lib/sso";
import { logoutUrl } from "@/lib/ssoClient";

export async function POST(req: NextRequest) {
  // 통합 로그인 세션이면 IdP 로그아웃 주소도 돌려준다 — 화면이 그리로 이동하면
  // 같은 계정으로 열린 다른 서비스(다른 지점·Phoenix·VOD 등)도 함께 로그아웃된다.
  const session = await verifySessionCookieValue(req.cookies.get(SESSION_COOKIE)?.value);
  const config = session?.sso ? ssoConfig(req.nextUrl.origin) : null;
  let ssoLogoutUrl: string | undefined;
  if (config) {
    try {
      ssoLogoutUrl = await logoutUrl(config);
    } catch (error) {
      console.error("[sso] logout url failed", (error as Error).message);
    }
  }
  const res = NextResponse.json({ ok: true, ...(ssoLogoutUrl ? { ssoLogoutUrl } : {}) });
  res.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
