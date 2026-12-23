import { redirect } from "next/navigation";

// 대시보드는 첫 화면(/director)의 "오늘 현황"으로 합쳤다. 예전 주소·즐겨찾기는 첫 화면으로 보낸다.
export default function DirectorDashboardPage() {
  redirect("/director#today-overview");
}
