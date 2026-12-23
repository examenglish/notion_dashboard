import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import DirectorTopbar from "@/components/director/DirectorTopbar";
import InputClient from "@/components/InputClient";
import { todayKST, formatDateLabel } from "@/lib/date";

const SECTIONS = ["schedule", "students", "ops", "records"] as const;
type Section = (typeof SECTIONS)[number];

// 메뉴 하나 = 화면 하나: ?tab=records(수업·코칭 기록) / schedule(일정 등록) / students(학생 등록·수정) / ops(반·조교·직원 관리)
export default async function DirectorInputPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const sp = await searchParams;
  const section: Section = SECTIONS.includes(sp.tab as Section) ? (sp.tab as Section) : "schedule";
  const session = await getSession();
  if (!session) redirect("/login?next=/director/input");
  if (!session.role || !["원장", "행정", "강사", "조교"].includes(session.role)) redirect("/dashboard");

  const branchName = process.env.NEXT_PUBLIC_BRANCH_NAME ?? "이그잼영어학원";

  return (
    <>
        <DirectorTopbar staffName={session.name} role={session.role ?? ""} branchName={branchName} dateLabel={formatDateLabel(todayKST())} />

        <main className="flex-1 overflow-y-auto bg-muted/50 px-6 py-6">
          <InputClient key={section} role={session.role} staffId={session.staffId} embedded section={section} />
        </main>
    </>
  );
}
