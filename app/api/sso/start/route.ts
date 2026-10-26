import { NextRequest, NextResponse } from "next/server";
import { SSO_PENDING_COOKIE, ssoConfig } from "@/lib/sso";
import { encodePending, safeReturnTo, startLogin } from "@/lib/ssoClient";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const config = ssoConfig(req.nextUrl.origin);
  if (!config) return NextResponse.redirect(new URL("/login?sso_error=disabled", req.url));
  try {
    const { url, pending } = await startLogin(config, safeReturnTo(req.nextUrl.searchParams.get("next"), "/director"));
    const res = NextResponse.redirect(url);
    res.cookies.set(SSO_PENDING_COOKIE, encodePending(pending), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/api/sso",
      maxAge: 600,
    });
    return res;
  } catch (error) {
    console.error("[sso] start failed", (error as Error).message);
    return NextResponse.redirect(new URL("/login?sso_error=unavailable", req.url));
  }
}
