import { NextRequest, NextResponse } from "next/server";
import { todayKST } from "@/lib/date";
import { appBaseUrl, sendBriefingGapNotice } from "@/lib/briefingNotify";

export const dynamic = "force-dynamic";

// Vercel Cron(매일 저녁, vercel.json) — 오늘 수업기록이 빠진 반·교시를 담당 선생님 이름과
// 입력 링크로 Slack에 안내한다. promote-waitlist와 같은 CRON_SECRET 인증.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = await sendBriefingGapNotice(todayKST(), appBaseUrl(req.nextUrl.origin));
  return NextResponse.json({ ok: true, ...result });
}
