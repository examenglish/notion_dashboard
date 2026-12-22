import { NextRequest, NextResponse } from "next/server";
import { buildMemoryImport, fetchMemoryWordScores, memoryConfig } from "@/lib/memoryScores";
import { getStudentMemoryLinks, setStudentMemoryLink } from "@/lib/notion";

export const dynamic = "force-dynamic";

// GET ?date=YYYY-MM-DD&students=[{id,name}](JSON) → 학생별 메모리 단어시험 점수·연결 제안
export async function GET(req: NextRequest) {
  if (!memoryConfig()) return NextResponse.json({ enabled: false });
  const date = req.nextUrl.searchParams.get("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "날짜가 올바르지 않습니다." }, { status: 400 });
  let roster: { id: string; name: string }[];
  try {
    roster = JSON.parse(req.nextUrl.searchParams.get("students") ?? "[]");
    if (!Array.isArray(roster) || roster.some((s) => typeof s?.id !== "string" || typeof s?.name !== "string")) throw new Error();
  } catch {
    return NextResponse.json({ error: "학생 명단이 올바르지 않습니다." }, { status: 400 });
  }
  try {
    const [data, links] = await Promise.all([fetchMemoryWordScores(date), getStudentMemoryLinks(roster.map((s) => s.id))]);
    return NextResponse.json({
      enabled: true,
      rows: buildMemoryImport(roster, links, data),
      memoryStudents: data.students,
      scoreCount: data.scores.length,
    });
  } catch (error) {
    console.error("[memory-scores] fetch failed", (error as Error).message);
    return NextResponse.json({ error: "메모리에서 점수를 가져오지 못했습니다." }, { status: 502 });
  }
}

// POST {studentId, memoryStudentId|null} → 선생님이 확인한 연결 저장(또는 해제)
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const studentId = typeof body?.studentId === "string" ? body.studentId : "";
  const memoryStudentId = typeof body?.memoryStudentId === "string" && body.memoryStudentId ? body.memoryStudentId : null;
  if (!studentId) return NextResponse.json({ error: "학생이 없습니다." }, { status: 400 });
  const ok = await setStudentMemoryLink(studentId, memoryStudentId);
  return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "연결을 저장하지 못했습니다." }, { status: 400 });
}
