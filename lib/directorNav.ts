// 원장(/director) 화면의 정보구조 — 사이드바·전체 보기(사이트맵)·현재 위치(breadcrumb)가 모두 이 한 곳을 쓴다.
// 실제로 있는 화면만 넣는다(없는 기능을 메뉴로 만들지 않는다). sidebar:false 항목은 전체 보기에만 나온다.

export type DirectorNavLink = {
  href: string;
  label: string;
  desc: string;
  roles?: string[]; // 없으면 원장·행정·강사·조교 모두
  sidebar?: boolean; // 기본 true
};

export type DirectorNavGroup = {
  key: string;
  label: string;
  desc: string;
  links: DirectorNavLink[];
  defaultCollapsed?: boolean;
};

export const DIRECTOR_HOME: DirectorNavLink = { href: "/director", label: "홈", desc: "자연어 입력, 지금 처리할 것, 오늘 현황(출결·일정·상담·클리닉)을 한 화면에서 봅니다." };

// 메뉴는 하루 업무 흐름 순서다: 오늘 할 일 → 수업 → 학생 → 보강·재시 → (가끔 쓰는) 관리.
// 오늘 현황(옛 대시보드)은 홈 안으로 들어갔다.
export const DIRECTOR_NAV: DirectorNavGroup[] = [
  {
    key: "today",
    label: "오늘",
    desc: "내 업무·업무풀·검토 대기.",
    links: [{ href: "/director/tasks", label: "업무 보드", desc: "내 업무, 업무풀, 검토 대기, 담당자 배정" }],
  },
  {
    key: "classes",
    label: "수업",
    desc: "수업·코칭 기록 입력과 일정 등록.",
    links: [
      { href: "/director/input?tab=records", label: "수업 · 코칭 기록", desc: "반 진도, 과제, 단어시험, 코칭 기록 입력" },
      { href: "/director/input?tab=schedule", label: "일정 등록", desc: "보강·재시·상담 등 일정을 폼으로 등록" },
      { href: "/director/briefings", label: "오늘 브리핑 보내기", desc: "교시별 기록여부 확인, 학생별 하루 통합 브리핑 복사, 미입력 Slack 안내", roles: ["원장", "행정"] },
    ],
  },
  {
    key: "students",
    label: "학생",
    desc: "학생을 찾고, 학생별 기록·시험대비·리포트를 이어서 봅니다.",
    links: [
      { href: "/director/students", label: "전체 학생", desc: "이름 검색 → 학생 요약, 학생 기록, 보강·상담 등 전체기록" },
      { href: "/director/exam-prep", label: "시험대비", desc: "학교·학년·학생으로 찾아 시험대비 시트 작성" },
      { href: "/director/reports", label: "학생 리포트", desc: "기간·반·학교·학생 단위 학부모 발송용 리포트", roles: ["원장", "행정"] },
      { href: "/director/input?tab=students", label: "학생 등록 · 수정", desc: "신규 학생 등록, 반 배정, 정보 수정", roles: ["원장", "행정"] },
      { href: "/director/student-levels", label: "학생 레벨", desc: "학생별 학습 레벨 관리", roles: ["원장"] },
    ],
  },
  {
    key: "makeups",
    label: "보강 · 재시",
    desc: "보강·재시 일정과 재시험·숙제·암기 확인이 필요한 학생.",
    links: [
      { href: "/director/makeups", label: "보강 · 재시 일정", desc: "예정·오늘·지난 미완료·완료 보강과 재시험 일정(Slack·입력창에서 등록한 것 포함)" },
      { href: "/director/checks", label: "확인 필요 학생", desc: "최근 2주 학생 기록의 재시험 필요·숙제 미완료·암기 미완료" },
    ],
  },
  {
    key: "manage",
    label: "관리",
    desc: "자료(보관 파일·매뉴얼)와 반·조교·직원 관리.",
    defaultCollapsed: true,
    links: [
      { href: "/director/files", label: "파일 검색 · 최근 파일", desc: "자동 보관된 파일 검색, Google Drive 원본 열기" },
      { href: "/director/manuals", label: "매뉴얼", desc: "업무 화면 사용법, 화면녹화 매뉴얼 만들기" },
      { href: "/director/input?tab=ops", label: "반 · 조교 · 직원 관리", desc: "반 관리, 조교 배정, 근무표, 직원 계정(원장)", roles: ["원장", "행정"] },
    ],
  },
];

export const DIRECTOR_SITEMAP_HREF = "/director/sitemap";

const link = (href: string): DirectorNavLink => {
  for (const g of DIRECTOR_NAV) for (const l of g.links) if (l.href === href) return l;
  throw new Error(`unknown director link ${href}`);
};

const ASSISTANT_NAV: DirectorNavGroup[] = [
  { key: "today", label: "오늘", desc: "나에게 배정된 업무와 업무풀", links: [{ ...link("/director/tasks"), label: "내 업무" }] },
  { key: "classes", label: "수업", desc: "수업·코칭 기록", links: [link("/director/input?tab=records")] },
  { key: "students", label: "학생", desc: "학생 찾기와 학생별 기록·시험대비", links: [link("/director/students"), link("/director/exam-prep")] },
  { key: "makeups", label: "보강 · 재시", desc: "오늘·예정 보강, 재시험·숙제·암기 확인 필요 학생", links: [link("/director/makeups"), link("/director/checks")] },
  { key: "manage", label: "자료", desc: "보관 파일과 매뉴얼", links: [link("/director/files"), link("/director/manuals")] },
];

const ADMIN_NAV: DirectorNavGroup[] = [
  { key: "today", label: "오늘", desc: "내 업무·업무풀·검토 대기, 브리핑 보내기", links: [link("/director/tasks"), link("/director/briefings")] },
  {
    key: "makeups",
    label: "보강 · 일정",
    desc: "보강·재시 일정과 일정 등록",
    links: [link("/director/makeups"), link("/director/input?tab=schedule"), link("/director/checks")],
  },
  { key: "students", label: "학생", desc: "학생 찾기, 등록·수정, 학부모 리포트", links: [link("/director/students"), link("/director/input?tab=students"), link("/director/reports")] },
  { key: "manage", label: "관리", desc: "보관 파일·매뉴얼, 반·조교 관리", defaultCollapsed: true, links: [link("/director/files"), link("/director/manuals"), link("/director/input?tab=ops")] },
];

/** 역할별 메뉴(사이드바·전체 보기 공용). 권한 필터는 기존 role 값만 쓴다. */
export function navForRole(role: string): DirectorNavGroup[] {
  const base = role === "조교" ? ASSISTANT_NAV : role === "행정" ? ADMIN_NAV : DIRECTOR_NAV;
  return base.map((g) => ({ ...g, links: visibleLinks(g.links, role) })).filter((g) => g.links.length > 0);
}

export function visibleLinks(links: DirectorNavLink[], role: string): DirectorNavLink[] {
  return links.filter((l) => !l.roles || l.roles.includes(role));
}

export function visibleGroups(role: string, forSidebar = false): DirectorNavGroup[] {
  return DIRECTOR_NAV.map((g) => ({ ...g, links: visibleLinks(g.links, role).filter((l) => !forSidebar || l.sidebar !== false) })).filter(
    (g) => g.links.length > 0
  );
}

/** 현재 경로(+ ?tab)에 맞는 메뉴 항목. 가장 구체적인 href가 이긴다. */
export function findNavLocation(pathname: string, tab: string | null): { group: DirectorNavGroup; link: DirectorNavLink } | null {
  let best: { group: DirectorNavGroup; link: DirectorNavLink; score: number } | null = null;
  for (const group of DIRECTOR_NAV) {
    for (const link of group.links) {
      const [path, query] = link.href.split("?");
      const linkTab = query ? new URLSearchParams(query).get("tab") : null;
      if (!(pathname === path || pathname.startsWith(`${path}/`))) continue;
      if (linkTab && linkTab !== (tab ?? "schedule")) continue;
      const score = path.length + (linkTab ? 100 : 0);
      if (!best || score > best.score) best = { group, link, score };
    }
  }
  return best ? { group: best.group, link: best.link } : null;
}
