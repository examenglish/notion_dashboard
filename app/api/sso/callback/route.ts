import { NextRequest, NextResponse } from "next/server";
import { createSessionCookieValue, SESSION_COOKIE } from "@/lib/session";
import { sessionFromIdentity, SSO_PENDING_COOKIE, ssoConfig } from "@/lib/sso";
import { completeLogin, decodePending } from "@/lib/ssoClient";

export const dynamic = "force-dynamic";

function backToLogin(req: NextRequest, message: string) {
  const url = new URL("/login", req.url);
  url.searchParams.set("sso_error", message);
  const res = NextResponse.redirect(url);
  res.cookies.set(SSO_PENDING_COOKIE, "", { path: "/api/sso", maxAge: 0 });
  return res;
}

export async function GET(req: NextRequest) {
  const config = ssoConfig(req.nextUrl.origin);
  if (!config) return backToLogin(req, "통합 로그인이 꺼져 있습니다.");
  const pending = decodePending(req.cookies.get(SSO_PENDING_COOKIE)?.value);
  let identity;
  try {
    identity = await completeLogin(config, req.nextUrl.searchParams, pending);
  } catch (error) {
    console.error("[sso] callback rejected", (error as Error).message);
    return backToLogin(req, "통합 로그인을 확인하지 못했습니다. 다시 시도해 주세요.");
  }
  const result = await sessionFromIdentity(identity);
  if (!result.ok) return backToLogin(req, result.message);

  const res = NextResponse.redirect(new URL(pending!.returnTo || "/director", req.url));
  res.cookies.set(SESSION_COOKIE, await createSessionCookieValue(result.session), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 12, // 12 hours — PIN 로그인과 같다
  });
  res.cookies.set(SSO_PENDING_COOKIE, "", { path: "/api/sso", maxAge: 0 });
  return res;
}
