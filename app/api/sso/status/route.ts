import { NextRequest, NextResponse } from "next/server";
import { ssoConfig } from "@/lib/sso";

export const dynamic = "force-dynamic";

// 로그인 화면이 "통합 로그인" 버튼을 보일지 정한다(설정값 자체는 내보내지 않는다).
export async function GET(req: NextRequest) {
  return NextResponse.json({ enabled: !!ssoConfig(req.nextUrl.origin) }, { headers: { "Cache-Control": "no-store" } });
}
