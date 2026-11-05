import { NextRequest, NextResponse } from "next/server";
import { upsertScheduleGuide } from "@/lib/notion";

export const dynamic = "force-dynamic";

// 날짜+항목 키 하나당 지침 하나 — 같은 키로 다시 보내면 덮어쓰고, 빈 내용을
// 보내면 그 지침을 지운다.
export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const date = typeof body?.date === "string" ? body.date : "";
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !key || key.includes("⟫")) {
    return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  }
  const label = typeof body?.label === "string" ? body.label.slice(0, 100) : "";
  const memo = typeof body?.memo === "string" ? body.memo : "";
  await upsertScheduleGuide({ date, key, label, memo });
  return NextResponse.json({ ok: true });
}
