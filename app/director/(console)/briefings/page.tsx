import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { todayKST, formatDateLabel } from "@/lib/date";
import DirectorTopbar from "@/components/director/DirectorTopbar";
import DailyBriefingsClient from "@/components/director/DailyBriefingsClient";

// 오늘 브리핑 보내기(행정) — 교시로 나눠 기록한 반도 학생마다 하루치를 한 통으로.
export default async function DirectorBriefingsPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const sp = await searchParams;
  const session = await getSession();
  if (!session) redirect(`/login?next=${encodeURIComponent(`/director/briefings${sp.date ? `?date=${sp.date}` : ""}`)}`);
  if (!session.role || !["원장", "행정", "강사"].includes(session.role)) redirect("/dashboard");
  const today = todayKST();
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : today;
  return (
    <>
      <DirectorTopbar
        staffName={session.name}
        role={session.role ?? ""}
        branchName={process.env.NEXT_PUBLIC_BRANCH_NAME ?? "이그잼영어학원"}
        dateLabel={formatDateLabel(today)}
        greetingTitle="오늘 브리핑 보내기"
      />
      <main className="flex-1 overflow-y-auto bg-muted/50 px-6 py-6">
        <DailyBriefingsClient initialDate={date} canNotify={["원장", "행정"].includes(session.role)} />
      </main>
    </>
  );
}
