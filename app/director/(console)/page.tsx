import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { todayKST, formatDateLabel } from "@/lib/date";
import DirectorTopbar from "@/components/director/DirectorTopbar";
import AiUnifiedInput from "@/components/AiUnifiedInput";
import HomeToday from "@/components/director/HomeToday";
import TodayOverview from "@/components/director/TodayOverview";
import "../landing.css";

// 첫 화면 하나 — 예전 "원장 홈"(입력창·오늘 할 일)과 "오늘 대시보드"를 합쳤다.
//  1) 자연어 입력  2) 지금 처리할 것(건수 → 누르면 처리 화면)  3) 오늘 현황(참고 정보, 접을 수 있음)
// 강사·조교는 현황을 기본으로 접어 둔다 — 내 업무와 처리할 것이 먼저 보이게.
export default async function DirectorHomePage() {
  const session = await getSession();
  if (!session) redirect("/login?next=/director");
  const role = session.role ?? "";
  if (!["원장", "행정", "강사", "조교"].includes(role)) redirect("/dashboard");

  const today = todayKST();
  const branchName = process.env.NEXT_PUBLIC_BRANCH_NAME ?? "이그잼영어학원";
  const overviewOpen = role === "원장" || role === "행정";

  return (
    <>
      <DirectorTopbar
        staffName={session.name}
        role={role}
        branchName={branchName}
        dateLabel={formatDateLabel(today)}
        greetingTitle="오늘"
        greetingText={`${session.name} ${role === "원장" ? "원장님" : "선생님"}, 지금 처리할 것부터 보여 드립니다.`}
      />

      <main className="home-console flex-1 overflow-y-auto bg-muted/50 px-6 py-5">
        <div className="mx-auto flex max-w-6xl flex-col gap-5">
          <AiUnifiedInput role={role} compact />

          <Suspense fallback={<p className="home-today-empty">지금 처리할 것을 불러오는 중…</p>}>
            <HomeToday role={role} staffId={session.staffId} staffName={session.name} today={today} compact />
          </Suspense>

          <details id="today-overview" className="home-overview" open={overviewOpen}>
            <summary>오늘 현황 — 출결·일정·상담·클리닉·보강 확정</summary>
            <div className="home-overview-body">
              <Suspense fallback={<p className="home-today-empty">오늘 현황을 불러오는 중…</p>}>
                <TodayOverview today={today} role={role} staffId={session.staffId} staffName={session.name} />
              </Suspense>
            </div>
          </details>
        </div>
      </main>
    </>
  );
}
