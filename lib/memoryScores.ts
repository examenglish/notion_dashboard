// 메모리(Memory Ascent, 단어 앱)의 그날 단어시험 점수를 수업기록 입력 화면으로 가져온다.
// 메모리 쪽 읽기 전용 API(/api/v1/integrations/webapp/word-scores)를 서버끼리 공유한 키로 부른다.
// 학생 연결(웹앱 학생 ↔ 메모리 학생)은 웹앱 students.source_payload.memory.studentId에 저장한다.
// 이름이 같은 학생을 "제안"만 하고, 선생님이 확인해야 연결된다. 연결된 학생만 점수를 채운다.
// MEMORY_* 환경변수가 없으면 이 기능은 꺼진다.

export type MemoryStudent = { id: string; name: string; classId: string; className: string };
export type MemoryScore = {
  studentId: string;
  classId: string;
  testId: string;
  kind: "MAIN" | "RETAKE_1" | "RETAKE_2";
  date: string;
  correctCount: number | null;
  questionCount: number;
  score: number;
  passed: boolean;
};
export type MemoryWordScores = { academyId: string; date: string; students: MemoryStudent[]; scores: MemoryScore[] };

export function memoryConfig() {
  const url = process.env.MEMORY_API_URL;
  const key = process.env.MEMORY_INTEGRATION_KEY;
  if (!url || !key) return null;
  return { url: url.replace(/\/$/, ""), key, academyId: process.env.MEMORY_ACADEMY_ID, branchId: process.env.MEMORY_BRANCH_ID };
}

export async function fetchMemoryWordScores(date: string): Promise<MemoryWordScores> {
  const config = memoryConfig();
  if (!config) throw new Error("MEMORY_NOT_CONFIGURED");
  const params = new URLSearchParams({ date });
  if (config.academyId) params.set("academyId", config.academyId);
  if (config.branchId) params.set("branchId", config.branchId);
  const res = await fetch(`${config.url}/api/v1/integrations/webapp/word-scores?${params}`, {
    headers: { authorization: `Bearer ${config.key}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`MEMORY_HTTP_${res.status}`);
  return (await res.json()) as MemoryWordScores;
}

export const normalizeName = (name: string) => name.replace(/\s+/g, "").trim();

/** "맞은개수/전체개수" — 맞은개수가 없는 옛 기록은 점수(100점 만점)만 쓴다. */
export function scoreRaw(s: MemoryScore): string {
  return s.correctCount == null ? String(s.score) : `${s.correctCount}/${s.questionCount}`;
}

export type MemoryImportRow = {
  studentId: string;
  /** 확정된 연결 */
  memoryStudentId: string | null;
  /** 연결이 없을 때 같은 이름의 메모리 학생(1명이면 제안, 여러 명이면 선생님이 고름) */
  candidates: MemoryStudent[];
  main: { raw: string; passed: boolean } | null;
  retake: { raw: string; passed: boolean; attempt: 1 | 2 } | null;
};

/** 순수 함수: 웹앱 명단 + 저장된 연결 + 메모리 응답 → 학생별 가져오기 결과. */
export function buildMemoryImport(
  roster: { id: string; name: string }[],
  links: Record<string, string | null>,
  data: MemoryWordScores,
): MemoryImportRow[] {
  const byName = new Map<string, MemoryStudent[]>();
  for (const m of data.students) {
    const k = normalizeName(m.name);
    byName.set(k, [...(byName.get(k) ?? []), m]);
  }
  const linkedIds = new Set(Object.values(links).filter(Boolean) as string[]);
  return roster.map((s) => {
    const memoryStudentId = links[s.id] ?? null;
    const candidates = memoryStudentId ? [] : (byName.get(normalizeName(s.name)) ?? []).filter((m) => !linkedIds.has(m.id));
    const mine = memoryStudentId ? data.scores.filter((x) => x.studentId === memoryStudentId) : [];
    const main = mine.find((x) => x.kind === "MAIN");
    const retake = mine.find((x) => x.kind === "RETAKE_2") ?? mine.find((x) => x.kind === "RETAKE_1");
    return {
      studentId: s.id,
      memoryStudentId,
      candidates,
      main: main ? { raw: scoreRaw(main), passed: main.passed } : null,
      retake: retake ? { raw: scoreRaw(retake), passed: retake.passed, attempt: retake.kind === "RETAKE_2" ? 2 : 1 } : null,
    };
  });
}
