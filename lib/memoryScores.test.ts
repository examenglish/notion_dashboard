import { describe, expect, it } from "vitest";
import { buildMemoryImport, type MemoryWordScores } from "./memoryScores";

const data: MemoryWordScores = {
  academyId: "a",
  date: "2026-12-22",
  students: [
    { id: "m1", name: "김 하나", classId: "c", className: "중2A" },
    { id: "m2", name: "이두리", classId: "c", className: "중2A" },
    { id: "m3", name: "박세나", classId: "c", className: "중2A" },
    { id: "m4", name: "박세나", classId: "d", className: "중2B" },
  ],
  scores: [
    { studentId: "m1", classId: "c", testId: "t1", kind: "MAIN", date: "2026-12-22", correctCount: 23, questionCount: 25, score: 92, passed: true },
    { studentId: "m2", classId: "c", testId: "t2", kind: "MAIN", date: "2026-12-22", correctCount: 15, questionCount: 25, score: 60, passed: false },
    { studentId: "m2", classId: "c", testId: "t0", kind: "RETAKE_1", date: "2026-12-22", correctCount: null, questionCount: 25, score: 92, passed: true },
  ],
};

describe("buildMemoryImport", () => {
  it("fills only linked students and suggests same-name candidates for the rest", () => {
    const roster = [
      { id: "w1", name: "김하나" },
      { id: "w2", name: "이두리" },
      { id: "w3", name: "박세나" },
      { id: "w4", name: "최없음" },
    ];
    const rows = buildMemoryImport(roster, { w1: "m1", w2: "m2", w3: null, w4: null }, data);
    expect(rows[0]).toMatchObject({ memoryStudentId: "m1", candidates: [], main: { raw: "23/25", passed: true }, retake: null });
    expect(rows[1]).toMatchObject({ main: { raw: "15/25", passed: false }, retake: { raw: "92", passed: true, attempt: 1 } });
    expect(rows[2].candidates.map((c) => c.id)).toEqual(["m3", "m4"]);
    expect(rows[2].main).toBeNull();
    expect(rows[3].candidates).toEqual([]);
  });

  it("matches names ignoring spaces and never suggests a memory student already linked to someone else", () => {
    const rows = buildMemoryImport([{ id: "w1", name: "김하나" }, { id: "w9", name: "김하나" }], { w1: null, w9: "m1" }, data);
    expect(rows[0].candidates).toEqual([]);
    expect(buildMemoryImport([{ id: "w1", name: "김하나" }], { w1: null }, data)[0].candidates.map((c) => c.id)).toEqual(["m1"]);
  });
});
