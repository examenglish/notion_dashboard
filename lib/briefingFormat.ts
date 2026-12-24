// Shared by the server (actual DB⑤ content) and the client (preview modal)
// so the saved text always matches what the teacher reviewed before saving.
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

// 학생별 체크 표의 테스트/과제 점수 한 건 — 항목명 + 자유입력 값("8/10",
// 시험을 안 봤으면 "미응시" 그대로). 서버 쪽(AchievementScore={type,
// correct,total})과 클라이언트 쪽(InputClient의 ScoreEntry={type,raw})
// 두 shape을 각자 호출부에서 이 공통 형태로 맞춰 넘긴다 — 포맷팅 로직은
// 여기 한 곳에만 둔다.
export type BriefingScoreEntry = { type: string; raw: string };

// "8/10"을 브리핑에 그대로 적으면 강사들이 날짜(8월10일)로 오해하기 쉬워서
// 끝에 "점" 단위를 붙여 "8/10점"으로 바꾼다. "미응시"는 그대로 표시하고,
// 슬래시 없이 숫자만 입력된 경우("8")는 "8점"으로 표시한다.
function formatScoreValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "미응시") return "미응시";
  const [a, b] = trimmed.split("/");
  if (b) return `${a}/${b}점`;
  return /^\d+$/.test(a) ? `${a}점` : trimmed;
}

function formatScoreLines(scores?: BriefingScoreEntry[]): string[] {
  if (!scores || scores.length === 0) return [];
  const rows = scores.filter((s) => s.raw.trim() !== "").map((s) => `${s.type}: ${formatScoreValue(s.raw)}`);
  if (rows.length === 0) return [];
  return ["", "【테스트/과제 결과】", ...rows];
}

// 같은 반을 같은 날 교시로 나눠 기록할 때(1·2교시 또는 1·2·3교시) 앞 교시에
// 이미 저장된 진도/과제를 함께 넘기면 마지막 교시 브리핑 하나로 통합한다.
export type BriefingPeriodSection = { period: string; subjects?: string[]; progress: string; homework: string; nextAssignment?: string; notice?: string };

// 【진도】·【과제】 안을 수업과목별 "■ 문법" 제목 블록으로 나눈다(과목을 안 고른
// 교시는 "■ 1교시"). 내용이 빈 블록은 빼고, 전부 비면 빈 배열 → 그 항목 자체를 생략.
function subjectBlocks(sections: BriefingPeriodSection[], key: "progress" | "homework"): string[] {
  const blocks = sections
    .filter((s) => s[key].trim())
    .map((s) => [`■ ${s.subjects?.length ? s.subjects.join("·") : s.period}`, s[key].trim()]);
  return blocks.flatMap((b, i) => (i === 0 ? b : ["", ...b]));
}

export function formatBriefingText(input: {
  date: string; // YYYY-MM-DD
  className: string;
  studentName: string;
  subjects?: string[];
  progress: string;
  homework: string;
  nextAssignment: string;
  notice: string;
  vocabFail: boolean;
  homeworkIncomplete: boolean;
  absent: boolean;
  individualNotice?: string;
  scores?: BriefingScoreEntry[];
  periodSections?: BriefingPeriodSection[];
}): string {
  const merged = input.periodSections && input.periodSections.length > 1 ? input.periodSections : null;
  const [y, m, d] = input.date.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const lines = [
    "안녕하세요. 이그잼영어학원입니다.",
    `${m}/${d}(${weekday}) ${input.className} ${input.studentName} 학생 데일리 브리핑입니다.`,
  ];
  // 교시 통합이 아니면 이번 수업 하나를 같은 블록 형식으로 만든다(과목 미선택이면 제목 없이 내용만).
  const sections: BriefingPeriodSection[] = merged ?? [
    { period: "", subjects: input.subjects, progress: input.progress, homework: input.homework },
  ];
  const plain = !merged && !input.subjects?.length;
  const progressLines = plain ? [input.progress.trim()].filter(Boolean) : subjectBlocks(sections, "progress");
  lines.push("", "【진도】", ...(progressLines.length ? progressLines : ["-"]));
  const homeworkLines = plain ? [input.homework.trim()].filter(Boolean) : subjectBlocks(sections, "homework");
  if (homeworkLines.length) lines.push("", "【과제】", ...homeworkLines);
  const nextAssignment = merged
    ? merged.map((s) => s.nextAssignment?.trim()).filter(Boolean).join(" / ")
    : input.nextAssignment;
  if (nextAssignment) {
    lines.push("", "【다음시간 테스트】", nextAssignment);
  }
  if (input.absent) {
    lines.push("", "출결: 결석");
  } else {
    // 단어 점수(메모리에서 가져온 단어테스트·단어재시험 등)가 있으면 통과/미통과 줄은 빼고 점수만 적는다.
    const hasVocabScore = (input.scores ?? []).some((s) => s.type.trim().startsWith("단어") && s.raw.trim() !== "");
    lines.push("");
    if (!hasVocabScore) lines.push(`단어테스트: ${input.vocabFail ? "미통과 (재시험 필요)" : "통과"}`);
    lines.push(`과제 수행: ${input.homeworkIncomplete ? "미완료" : "완료"}`);
  }
  lines.push(...formatScoreLines(input.scores));
  const notice = merged ? Array.from(new Set(merged.map((s) => s.notice?.trim()).filter(Boolean))).join(" / ") : input.notice;
  if (notice) lines.push(`전달사항: ${notice}`);
  if (input.individualNotice) lines.push(`개별 안내사항: ${input.individualNotice}`);
  return lines.join("\n");
}
