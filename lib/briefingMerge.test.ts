import { describe, expect, it } from "vitest";
import { buildClassBriefings, mergeStudentFlags, periodStatuses, type BriefingStudentFlags } from "./briefingMerge";

const ok: BriefingStudentFlags = { absent: false, vocabFail: false, homeworkIncomplete: false, individualNotice: "", scores: [] };

describe("briefingMerge", () => {
  it("교시 두 개를 학생 한 통으로 — 과목별 블록, 점수·미통과 합침", () => {
    const out = buildClassBriefings({
      date: "2026-12-22",
      className: "중2A",
      studentNames: new Map([["s1", "김정아"]]),
      records: [
        { period: "2교시", subjects: ["독해"], progress: "Unit 4", homework: "", nextAssignment: "", notice: "", students: { s1: { ...ok, scores: [{ type: "독해테스트", raw: "7/10" }] } } },
        { period: "1교시", subjects: ["문법"], progress: "관계대명사", homework: "p.35", nextAssignment: "", notice: "", students: { s1: { ...ok, vocabFail: true } } },
      ],
    });
    expect(out).toHaveLength(1);
    const t = out[0].text;
    expect(t.indexOf("■ 문법")).toBeLessThan(t.indexOf("■ 독해"));
    expect(t).toContain("관계대명사");
    expect(t).toContain("Unit 4");
    expect(t).toContain("미통과");
    expect(t).toContain("독해테스트: 7/10점");
  });

  it("결석은 모든 교시 결석일 때만", () => {
    expect(mergeStudentFlags([{ ...ok, absent: true }, ok]).absent).toBe(false);
    expect(mergeStudentFlags([{ ...ok, absent: true }]).absent).toBe(true);
  });

  it("교시 담당 기준으로 미기록 교시를 찾는다", () => {
    const s = periodStatuses({ dayTeachers: { "1": "김", "2": "박" }, classTeachers: ["김", "박"], recordedPeriods: ["1교시"] });
    expect(s).toEqual([
      { period: "1교시", teacher: "김", recorded: true },
      { period: "2교시", teacher: "박", recorded: false },
    ]);
    expect(periodStatuses({ classTeachers: ["김"], recordedPeriods: [] })).toEqual([{ period: "", teacher: "김", recorded: false }]);
  });
});

describe("briefingNotify 학교급", () => {
  it("레벨·반 이름으로 초/중/고 판단", async () => {
    const { schoolLevelOf } = await import("./briefingMerge");
    expect(schoolLevelOf("초5A", "")).toBe("초등");
    expect(schoolLevelOf("중2A", "")).toBe("중등");
    expect(schoolLevelOf("고3 E반", "")).toBe("고등");
    expect(schoolLevelOf("화목 특강", "고등")).toBe("고등");
    expect(schoolLevelOf("화목 특강", "")).toBe(null);
  });
});

describe("단어 점수가 있으면 통과/미통과 줄 생략", () => {
  it("메모리 점수만 남긴다", async () => {
    const { formatBriefingText } = await import("./briefingFormat");
    const base = { date: "2026-12-22", className: "중2A", studentName: "김", progress: "p", homework: "", nextAssignment: "", notice: "", vocabFail: true, homeworkIncomplete: false, absent: false };
    const withScore = formatBriefingText({ ...base, scores: [{ type: "단어테스트", raw: "20/25" }] });
    expect(withScore).not.toContain("미통과");
    expect(withScore).toContain("단어테스트: 20/25점");
    expect(formatBriefingText(base)).toContain("단어테스트: 미통과");
  });
});
