import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDailyBriefingBundle } from "@/lib/notion";
import { appBaseUrl, sendBriefingGapNotice } from "@/lib/briefingNotify";

export const dynamic = "force-dynamic";

const validDate = (d: string | null): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);

// GET ?date → 반별 교시 기록여부 + 학생별 통합 브리핑
export async function GET(req: NextRequest) {
  const date = req.nextUrl.searchParams.get("date");
  if (!validDate(date)) return NextResponse.json({ error: "날짜가 올바르지 않습니다." }, { status: 400 });
  return NextResponse.json({ classes: await getDailyBriefingBundle(date) });
}

// POST ?date {only?: ["classId|교시"]} → 미기록 교시(고른 것만)를 지금 Slack으로 안내(원장·행정)
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session?.role || !["원장", "행정"].includes(session.role)) return NextResponse.json({ error: "권한이 없습니다." }, { status: 403 });
  const date = req.nextUrl.searchParams.get("date");
  if (!validDate(date)) return NextResponse.json({ error: "날짜가 올바르지 않습니다." }, { status: 400 });
  const body = await req.json().catch(() => null);
  const only = Array.isArray(body?.only) ? body.only.filter((x: unknown): x is string => typeof x === "string") : undefined;
  if (only && only.length === 0) return NextResponse.json({ error: "보낼 교시를 골라 주세요." }, { status: 400 });
  return NextResponse.json(await sendBriefingGapNotice(date, appBaseUrl(req.nextUrl.origin), only));
}
