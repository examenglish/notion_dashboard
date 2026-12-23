// 행정이 보내는 "하루 통합 브리핑" — 한 반을 교시로 나눠 여러 선생님이 따로 기록해도
// 학생마다 그날 모든 교시를 모아 한 통으로 만든다. 저장 순서와 상관없이 항상 같은 결과.
// DB 조회는 lib/notion.ts(getDailyBriefingBundle)에서, 여기는 순수 계산만.
import { formatBriefingText, type BriefingPeriodSection, type BriefingScoreEntry } from "./briefingFormat";

export type BriefingStudentFlags = {
  absent: boolean;
  vocabFail: boolean;
  homeworkIncomplete: boolean;
  individualNotice: string;
  scores: BriefingScoreEntry[];
};

export type BriefingPeriodRecord = {
  period: string; // "1교시" 등, 교시 구분 없이 저장했으면 ""
  subjects: string[];
  progress: string;
  homework: string;
  nextAssignment: string;
  notice: string;
  students: Record<string, BriefingStudentFlags>;
};

export type PeriodStatus = { period: string; teacher: string; recorded: boolean };

const periodOrder = (p: string) => (p ? Number.parseInt(p, 10) || 99 : 0);

// 여러 교시의 학생 체크를 하나로: 결석은 기록된 모든 교시에서 결석일 때만,
// 단어 미통과·과제 미완료는 한 교시라도 해당하면. 점수·개별 안내는 모두 모은다.
export function mergeStudentFlags(list: BriefingStudentFlags[]): BriefingStudentFlags {
  return {
    absent: list.length > 0 && list.every((f) => f.absent),
    vocabFail: list.some((f) => !f.absent && f.vocabFail),
    homeworkIncomplete: list.some((f) => !f.absent && f.homeworkIncomplete),
    individualNotice: Array.from(new Set(list.map((f) => f.individualNotice.trim()).filter(Boolean))).join(" / "),
    scores: list.flatMap((f) => f.scores),
  };
}

export function buildClassBriefings(input: {
  date: string;
  className: string;
  records: BriefingPeriodRecord[];
  studentNames: Map<string, string>;
}): { studentId: string; studentName: string; text: string }[] {
  const records = [...input.records].sort((a, b) => periodOrder(a.period) - periodOrder(b.period));
  if (records.length === 0) return [];
  const studentIds = Array.from(new Set(records.flatMap((r) => Object.keys(r.students))));
  const sections: BriefingPeriodSection[] = records.map((r) => ({
    period: r.period || "수업",
    subjects: r.subjects,
    progress: r.progress,
    homework: r.homework,
    nextAssignment: r.nextAssignment,
    notice: r.notice,
  }));
  const single = records.length === 1 ? records[0] : null;
  return studentIds
    .map((studentId) => {
      const studentName = input.studentNames.get(studentId) ?? "";
      const flags = mergeStudentFlags(records.map((r) => r.students[studentId]).filter((f): f is BriefingStudentFlags => !!f));
      const text = formatBriefingText({
        date: input.date,
        className: input.className,
        studentName,
        subjects: single?.subjects,
        progress: single?.progress ?? "",
        homework: single?.homework ?? "",
        nextAssignment: single?.nextAssignment ?? "",
        notice: single?.notice ?? "",
        vocabFail: flags.vocabFail,
        homeworkIncomplete: flags.homeworkIncomplete,
        absent: flags.absent,
        individualNotice: flags.individualNotice || undefined,
        scores: flags.scores,
        periodSections: single ? undefined : sections,
      });
      return { studentId, studentName, text };
    })
    .sort((a, b) => a.studentName.localeCompare(b.studentName, "ko"));
}

// 그 요일에 있어야 할 교시(반 관리의 요일별 교시 담당교사)와 실제 저장된 교시를 비교한다.
// 교시 담당을 안 정한 반은 "아무 기록이나 하나"면 완료.
export function periodStatuses(input: {
  dayTeachers?: Record<string, string>; // {"1": "김선생", "2": "박선생"}
  classTeachers: string[];
  recordedPeriods: string[]; // ["1교시", ""]
}): PeriodStatus[] {
  const expected = Object.entries(input.dayTeachers ?? {})
    .map(([p, teacher]) => ({ period: `${p}교시`, teacher }))
    .sort((a, b) => periodOrder(a.period) - periodOrder(b.period));
  const recorded = new Set(input.recordedPeriods);
  if (expected.length === 0) {
    return [{ period: "", teacher: input.classTeachers.join("·"), recorded: input.recordedPeriods.length > 0 }];
  }
  const statuses = expected.map((e) => ({ ...e, recorded: recorded.has(e.period) }));
  // 담당 지정 밖의 교시에 저장된 기록도 보여 준다.
  for (const p of input.recordedPeriods) {
    if (p && !expected.some((e) => e.period === p)) statuses.push({ period: p, teacher: "", recorded: true });
  }
  return statuses;
}

// 반의 학교급 — 레벨 값을 먼저, 없으면 반 이름(초5A·중2A·고3 E반)으로 판단.
export function schoolLevelOf(className: string, level: string): "초등" | "중등" | "고등" | null {
  for (const s of [level, className]) {
    const t = (s ?? "").trim();
    if (/초/.test(t.slice(0, 2)) || /초등/.test(t)) return "초등";
    if (/중/.test(t.slice(0, 2)) || /중등/.test(t)) return "중등";
    if (/고/.test(t.slice(0, 2)) || /고등/.test(t)) return "고등";
  }
  return null;
}
