import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import DirectorTopbar from "@/components/director/DirectorTopbar";
import InputClient from "@/components/InputClient";
import { todayKST, formatDateLabel } from "@/lib/date";

const SECTIONS = ["schedule", "students", "ops", "records"] as const;
type Section = (typeof SECTIONS)[number];

// 메뉴 하나 = 화면 하나: ?tab=records(수업·코칭 기록) / schedule(일정 등록) / students(학생 등록·수정) / ops(반·조교·직원 관리)
export default async function DirectorInputPage({ searchParams }: { searchParams: Promise<{ tab?: string; classId?: string; date?: string; period?: string }> }) {
  const sp = await searchParams;
  const section: Section = SECTIONS.includes(sp.tab as Section) ? (sp.tab as Section) : "schedule";
  const session = await getSession();
  if (!session) {
    const q = new URLSearchParams(Object.entries(sp).filter((e): e is [string, string] => typeof e[1] === "string"));
    redirect(`/login?next=${encodeURIComponent(`/director/input${q.size ? `?${q}` : ""}`)}`);
  }
  if (!session.role || !["원장", "행정", "강사", "조교"].includes(session.role)) redirect("/dashboard");

  // Slack 미입력 안내 링크(?classId&date&period) → 그 반·날짜·교시가 골라진 수업기록 화면
  const prefill =
    section === "records" && sp.classId
      ? { classId: sp.classId, date: sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : todayKST(), period: sp.period ?? "" }
      : undefined;
  const branchName = process.env.NEXT_PUBLIC_BRANCH_NAME ?? "이그잼영어학원";

  return (
    <>
        <DirectorTopbar staffName={session.name} role={session.role ?? ""} branchName={branchName} dateLabel={formatDateLabel(todayKST())} />

        <main className="flex-1 overflow-y-auto bg-muted/50 px-6 py-6">
          <InputClient key={section} role={session.role} staffId={session.staffId} embedded section={section} prefill={prefill} />
        </main>
    </>
  );
}
