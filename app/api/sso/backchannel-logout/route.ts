import { NextRequest, NextResponse } from "next/server";
import { endSessionsForSubject, ssoConfig } from "@/lib/sso";
import { verifyLogoutToken } from "@/lib/ssoClient";

export const dynamic = "force-dynamic";

// IdP(academy-sso)가 로그아웃·비활성화 때 서버 대 서버로 부른다. 서명된 logout_token만 받는다.
export async function POST(req: NextRequest) {
  const config = ssoConfig(req.nextUrl.origin);
  if (!config) return NextResponse.json({ error: "disabled" }, { status: 404 });
  const form = await req.formData().catch(() => null);
  const token = form?.get("logout_token");
  if (typeof token !== "string") return NextResponse.json({ error: "logout_token required" }, { status: 400 });
  try {
    const { sub } = await verifyLogoutToken(config, token);
    if (sub) await endSessionsForSubject(sub);
  } catch (error) {
    console.error("[sso] back-channel logout rejected", (error as Error).message);
    return NextResponse.json({ error: "invalid logout_token" }, { status: 400 });
  }
  return new NextResponse(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
