"use client";

import { Fragment, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import StudentPicker from "./StudentPicker";
import StaffPicker from "./StaffPicker";
import DailyBriefingPreviewModal from "./DailyBriefingPreviewModal";
import type { BriefingPeriodSection } from "@/lib/briefingFormat";

const PERIOD_OPTIONS = ["1교시", "2교시", "3교시"];

// 반 이름으로 학교급을 가린다(반에 학년 필드가 없음) — "고2"·"고등" → 고등, "중1"·"예비중1"·"중등" → 중등,
// "초6"·"초등" → 초등. 어디에도 안 맞으면 null(학교급 필터를 걸면 숨겨지고, 전체일 때만 보임).
const SCHOOL_LEVELS = ["초등", "중등", "고등"] as const;
type SchoolLevel = (typeof SCHOOL_LEVELS)[number];
function schoolLevelOf(name: string): SchoolLevel | null {
  if (/고\s*\d|고등/.test(name)) return "고등";
  if (/중\s*\d|중등/.test(name)) return "중등";
  if (/초\s*\d|초등/.test(name)) return "초등";
  return null;
}

// 반 선택 목록 앞머리 — 그 날짜에 기록이 있으면 ✅(교시가 나뉘었으면 "1·2교시"까지), 없으면 비움.
function recordStatusLabel(periods?: string[]): string {
  if (!periods || periods.length === 0) return "";
  const named = periods.filter(Boolean).map((p) => p.replace("교시", ""));
  return named.length ? `✅${named.join("·")}교시 ` : "✅ ";
}
import AssistantClinicForm from "./AssistantClinicForm";
import AttendanceCheckForm from "./AttendanceCheckForm";
import ClassAssistantAssignForm from "./ClassAssistantAssignForm";
import StaffScheduleForm from "./StaffScheduleForm";
import StaffRegisterForm from "./StaffRegisterForm";
import StaffResignForm from "./StaffResignForm";
import StaffAccountTable from "./StaffAccountTable";
import AssistantClinicPrintModal from "./AssistantClinicPrintModal";
import ClassManageForm from "./ClassManageForm";
import AssignClinicTaskForm from "./AssignClinicTaskForm";
import QuickScheduleForm from "./QuickScheduleForm";
import ClassRecordGapFinder from "./ClassRecordGapFinder";
import MakeupStatusCard from "./MakeupStatusCard";
import AbsenceReviewModal, { AbsenceReviewItem } from "./AbsenceReviewModal";
import { todayKST as todayStr } from "@/lib/date";
import { stripClassSuffix, achievementScoreToRaw } from "@/lib/format";
import type { MemoryImportRow, MemoryStudent } from "@/lib/memoryScores";

type ClassOption = { id: string; name: string; type?: string; days?: string[] };
type RosterStudent = { id: string; name: string };
// 그날 테스트/과제 채점 한 건 — "항목종류"(예: 단어테스트)와 정답수/총문항수.
// correct/total은 입력 중 빈 문자열을 허용해야 해서(다 채우기 전에는 숫자로
// 강제 변환하지 않음) 문자열로 들고 있다가 저장 시점에만 서버가 해석한다.
// 좁은 "맞은개수 / 전체개수" 두 칸짜리 입력이 브라우저·확장프로그램의
// 인증번호(OTP) 자동완성 휴리스틱을 건드려 실제 타이핑이 반영 안 되는
// 문제가 있었다 — 한 칸에 "8/10"처럼 직접 입력하는 자유 텍스트(raw)로
// 바꿔 그 패턴 자체를 없앤다. 서버 전송/로드 시점에만 correct/total로
// 변환한다(scoresToServer 참고).
type ScoreEntry = { type: string; raw: string };
type PerStudentFlags = {
  vocabFail: boolean;
  homeworkIncomplete: boolean;
  absent: boolean;
  late: boolean;
  individualNotice: string;
  scores: ScoreEntry[];
};

function blankPerStudent(): PerStudentFlags {
  return { vocabFail: false, homeworkIncomplete: false, absent: false, late: false, individualNotice: "", scores: [] };
}

const SUBJECT_OPTIONS = ["문법", "독해", "서술형", "구문", "듣기", "모의고사", "어법", "내신대비"];
// 자주 쓰는 테스트/과제 항목 — 원클릭으로 컬럼 추가, 목록에 없는 항목은
// 옆의 직접입력으로 얼마든지 늘릴 수 있다("추가 항목이 있을 수도 있다").
const SCORE_TYPE_SUGGESTIONS = ["단어테스트", "문법테스트", "독해테스트", "서술형과제"];
const GRADE_OPTIONS = ["초1", "초2", "초3", "초4", "초5", "초6", "중1", "중2", "중3", "고1", "고2", "고3"];
const STATUS_OPTIONS = ["재원", "대기생", "휴원", "퇴원"];

function confirmSave() {
  return window.confirm("저장하시겠습니까?");
}

function ClassRecordForm({
  canEditExisting,
  initialClassId,
  initialDate,
  initialPeriod,
}: {
  canEditExisting: boolean;
  initialClassId?: string;
  initialDate?: string;
  initialPeriod?: string;
}) {
  const [classes, setClasses] = useState<ClassOption[]>([]);
  const [classId, setClassId] = useState(initialClassId ?? "");
  const [manualClassName, setManualClassName] = useState("");
  const [date, setDate] = useState(initialDate ?? todayStr());
  const [period, setPeriod] = useState(initialPeriod ?? "");
  // 같은 반·같은 날 교시별로 이미 저장된 기록 — 기록여부 표시와 통합 브리핑용.
  const [periodRecords, setPeriodRecords] = useState<BriefingPeriodSection[]>([]);
  // 선택한 날짜의 반별 기록여부(classId → 저장된 교시, 교시 구분 없음은 "") — 반 목록에 바로 표시.
  const [recordStatus, setRecordStatus] = useState<Record<string, string[]>>({});
  const [recordStatusTick, setRecordStatusTick] = useState(0);
  const [subjects, setSubjects] = useState<string[]>([]);
  const [progress, setProgress] = useState("");
  const [homework, setHomework] = useState("");
  const [nextAssignment, setNextAssignment] = useState("");
  const [notice, setNotice] = useState("");
  const [reviewDays, setReviewDays] = useState("7");
  const [roster, setRoster] = useState<RosterStudent[]>([]);
  const [extraStudents, setExtraStudents] = useState<RosterStudent[]>([]);
  const [extraPickerId, setExtraPickerId] = useState("");
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [perStudent, setPerStudent] = useState<Record<string, PerStudentFlags>>({});
  // 오늘 이 반에서 실제로 채점한 테스트/과제 종류(표의 열) — 학생마다
  // 따로 고르지 않고 한 번만 정하면 모든 학생 행에 같은 열로 뜬다.
  const [scoreTypes, setScoreTypes] = useState<string[]>([]);
  const [scoreTypeInput, setScoreTypeInput] = useState("");
  // 개별 안내사항은 내용이 있는 학생만 기본으로 펼쳐두고, 나머지는 이
  // Set에 담긴 학생만 눌러서 펼친다 — 매 학생마다 빈 메모칸을 항상
  // 띄우던 것이 스크롤을 가장 많이 잡아먹던 원인이었다.
  const [openNoticeIds, setOpenNoticeIds] = useState<Set<string>>(new Set());
  const [showPreview, setShowPreview] = useState(false);
  // 방금 저장한 반·날짜·교시 — 저장 후에도 입력 내용을 지우지 않고 남겨 미리보기로
  // 브리핑을 다시 보고 복사할 수 있게 하되, 같은 기록이 두 번 저장되지 않게 저장 버튼을 잠근다.
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const recordKey = `${classId}|${manualClassName.trim()}|${date}|${period}`;
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [existingProgressId, setExistingProgressId] = useState<string | null>(null);
  const [savingScores, setSavingScores] = useState(false);
  const [scoresSaved, setScoresSaved] = useState(false);
  const [reviewItems, setReviewItems] = useState<AbsenceReviewItem[] | null>(null);
  const [includeExamClasses, setIncludeExamClasses] = useState(false);
  const [memoryRows, setMemoryRows] = useState<MemoryImportRow[] | null>(null);
  const [memoryStudents, setMemoryStudents] = useState<MemoryStudent[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryMsg, setMemoryMsg] = useState<string | null>(null);
  const [memoryPick, setMemoryPick] = useState<Record<string, string>>({});
  useEffect(() => {
    setMemoryRows(null);
    setMemoryMsg(null);
    setMemoryPick({});
  }, [classId, date]);
  // 반 목록 학교급 필터 — 아무것도 안 고르면 전체.
  const [levelFilter, setLevelFilter] = useState<SchoolLevel[]>([]);
  // 반이 너무 많이 펼쳐져 찾기 힘들다 — 기본은 "고른 날짜에 수업이 있는 반"만, 반을 고르면 목록을 접는다.
  const [onlyDayClasses, setOnlyDayClasses] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(!initialClassId);
  // 반을 모를 때 학생 이름으로 찾아 그 학생의 반을 바로 고른다.
  const [studentQuery, setStudentQuery] = useState("");
  const [studentHits, setStudentHits] = useState<{ id: string; name: string; classIds: string[] }[]>([]);
  useEffect(() => {
    const q = studentQuery.trim();
    if (!q) {
      setStudentHits([]);
      return;
    }
    const handle = setTimeout(() => {
      fetch(`/api/students?q=${encodeURIComponent(q)}`)
        .then((r) => r.json())
        .then((list: { id: string; name: string; classIds?: string[] }[]) =>
          setStudentHits((Array.isArray(list) ? list : []).slice(0, 8).map((st) => ({ ...st, classIds: st.classIds ?? [] })))
        )
        .catch(() => setStudentHits([]));
    }, 250);
    return () => clearTimeout(handle);
  }, [studentQuery]);

  // 결석 체크 후 그 날짜(당일 포함)의 결석 검토 팝업을 바로 띄운다 — 담당교사가
  // 이미 지정된 건은 서버가 걸러서 내려주므로, 항목이 남아있으면 실제로
  // 처리(지각 정정/보강 취소/담당자 지정)가 필요한 경우다. 행정/원장이 아니면
  // 서버가 빈 목록을 내려줘 자연히 아무 일도 일어나지 않는다.
  function maybeOpenReview() {
    const hasAbsent = Object.values(perStudent).some((f) => f.absent);
    if (!hasAbsent) return;
    fetch(`/api/absence-review?date=${encodeURIComponent(date)}`)
      .then((r) => r.json())
      .then((data: { items: AbsenceReviewItem[] }) => {
        if (data.items?.length > 0) setReviewItems(data.items);
      });
  }

  useEffect(() => {
    if (!date) return;
    let cancelled = false;
    fetch(`/api/class-record?date=${encodeURIComponent(date)}`)
      .then((r) => r.json())
      .then((data: { recordStatus?: Record<string, string[]> }) => {
        if (!cancelled) setRecordStatus(data?.recordStatus ?? {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [date, recordStatusTick]);

  useEffect(() => {
    fetch("/api/classes")
      .then((r) => r.json())
      .then((list: ClassOption[]) => {
        // 반 선택 목록(과 브리핑 미리보기의 반 목록)을 일반 반 먼저, [시험대비] 반은 그 아래로
        // 모아 각각 반 이름 가나다·숫자순으로.
        const isExam = (c: ClassOption) => (c.type === "시험대비" ? 1 : 0);
        setClasses(
          [...list].sort(
            (a, b) =>
              isExam(a) - isExam(b) ||
              stripClassSuffix(a.name).localeCompare(stripClassSuffix(b.name), "ko", { numeric: true })
          )
        );
      });
  }, []);

  // 시험대비반은 기본적으로 목록에서 숨기되(체크박스로 펼쳐볼 수 있음), 이미
  // 골라둔 반이 시험대비반이면 체크를 나중에 꺼도 선택값이 안 사라지게 한다.
  const weekday = "일월화수목금토"[new Date(`${date}T00:00:00`).getDay()];
  const hasClassOn = (c: ClassOption) => (c.days ?? []).includes(weekday);
  const classQuery = studentQuery.trim().replace(/\s+/g, "");
  const nameMatched = classQuery ? classes.filter((c) => stripClassSuffix(c.name).replace(/\s+/g, "").includes(classQuery)) : [];
  const baseVisible = classes.filter(
    (c) =>
      (includeExamClasses || c.type !== "시험대비") &&
      (levelFilter.length === 0 || levelFilter.includes(schoolLevelOf(c.name) as SchoolLevel))
  );
  const dayVisible = baseVisible.filter(hasClassOn);
  // 검색어가 반 이름과 맞으면 그 반들만(요일·학교급 필터 무시), 아니면 필터 결과. 고른 반은 늘 남긴다.
  const visibleClasses = (nameMatched.length > 0 ? nameMatched : onlyDayClasses ? dayVisible : baseVisible).concat(
    classes.filter((c) => c.id === classId && !(nameMatched.length > 0 ? nameMatched : onlyDayClasses ? dayVisible : baseVisible).includes(c))
  );

  useEffect(() => {
    if (!classId) return;
    setLoadingRoster(true);
    fetch(`/api/students?classId=${classId}`)
      .then((r) => r.json())
      .then((list: RosterStudent[]) => {
        setRoster(list);
        setExtraStudents([]); // switching class clears any manually-called-up guests
        setPerStudent(Object.fromEntries(list.map((s) => [s.id, blankPerStudent()])));
      })
      .finally(() => setLoadingRoster(false));
  }, [classId]);

  // If this class+date already has a saved 수업 기록, load it back in so
  // re-opening the same class/day edits the existing record instead of
  // silently creating a duplicate. Runs after the roster-reset effect above
  // (declared later => applied later), so it overwrites the blank flags.
  useEffect(() => {
    if (!classId || !date) {
      setExistingProgressId(null);
      setPeriodRecords([]);
      return;
    }
    let cancelled = false;
    const periodQuery = period ? `&period=${encodeURIComponent(period)}` : "";
    Promise.all([
      fetch(`/api/class-record?classId=${classId}&date=${date}${periodQuery}`).then((r) => r.json()),
      fetch(`/api/students?classId=${classId}`).then((r) => r.json()),
    ]).then(([data, rosterList]: [{ existing: any; plannedAbsentIds: string[]; periodRecords?: BriefingPeriodSection[] }, RosterStudent[]]) => {
      if (cancelled) return;
      setPeriodRecords(data?.periodRecords ?? []);
      const rec = data?.existing;
      const plannedAbsentIds = data?.plannedAbsentIds ?? [];
      if (!rec) {
        setExistingProgressId(null);
        // 같은 반을 켜둔 채 날짜만 바꾼 경우, 이 분기(그 날짜엔 기존 기록이
        // 없음)는 롯스터가 바뀔 때만 도는 초기화 effect를 타지 않는다 —
        // 그대로 두면 이전 날짜에 입력했던 진도/과제 텍스트와 학생별
        // 결석·지각·단어미통과·과제미완료 체크가 새 날짜 입력에 섞여
        // 들어간다. 그래서 여기서 명시적으로 빈 상태로 리셋한다.
        setSubjects([]);
        setProgress("");
        setHomework("");
        setNextAssignment("");
        setNotice("");
        setExtraStudents([]);
        setPerStudent(Object.fromEntries(rosterList.map((s) => [s.id, blankPerStudent()])));
        setScoreTypes([]);
        setOpenNoticeIds(new Set());
        // 행정실에 "결석예정"으로 이미 접수된 학생은 결석 체크를 미리
        // 반영해 강사가 다시 체크하지 않게 한다.
        if (plannedAbsentIds.length > 0) {
          setPerStudent((cur) => {
            const next = { ...cur };
            for (const sid of plannedAbsentIds) {
              if (next[sid]) next[sid] = { ...next[sid], absent: true };
            }
            return next;
          });
        }
        return;
      }
      setExistingProgressId(rec.progressId);
      setSubjects(rec.subjects ?? []);
      setProgress(rec.progress ?? "");
      setHomework(rec.homework ?? "");
      setNextAssignment(rec.nextAssignment ?? "");
      setNotice(rec.notice ?? "");
      const rosterIds = new Set(rosterList.map((s) => s.id));
      const extraIds: string[] = (rec.studentIds ?? []).filter((id: string) => !rosterIds.has(id));
      setPerStudent((cur) => {
        const next = { ...cur };
        for (const sid of rec.studentIds ?? []) {
          const loaded = rec.perStudent[sid];
          next[sid] = loaded
            ? {
                ...blankPerStudent(),
                ...loaded,
                // 서버는 {type,correct,total}로 내려주는데, 이 폼은 "8/10"
                // 한 칸짜리 자유입력(raw)으로 다룬다 — 로드 시점에 합쳐준다.
                scores: (loaded.scores ?? []).map((sc: { type: string; correct: string; total: string }) => ({
                  type: sc.type,
                  raw: achievementScoreToRaw(sc),
                })),
              }
            : blankPerStudent();
        }
        return next;
      });
      // 이미 저장된 항목 종류를 그대로 열로 복원하고(등장 순서 유지),
      // 내용이 있는 개별 안내사항은 다시 열어서 보여준다.
      const loadedTypes: string[] = [];
      const seenTypes = new Set<string>();
      const toOpen = new Set<string>();
      for (const sid of rec.studentIds ?? []) {
        const loaded = rec.perStudent[sid];
        if (!loaded) continue;
        for (const sc of loaded.scores ?? []) {
          if (!seenTypes.has(sc.type)) {
            seenTypes.add(sc.type);
            loadedTypes.push(sc.type);
          }
        }
        if (loaded.individualNotice) toOpen.add(sid);
      }
      setScoreTypes(loadedTypes);
      setOpenNoticeIds(toOpen);
      if (extraIds.length > 0) {
        Promise.all(extraIds.map((id) => fetch(`/api/students/${id}`).then((r) => r.json()))).then((results) => {
          if (cancelled) return;
          setExtraStudents((cur) => {
            const have = new Set(cur.map((s) => s.id));
            const added = results
              .map((d: any) => ({ id: d.student.id, name: d.student.name }))
              .filter((s) => !have.has(s.id));
            return [...cur, ...added];
          });
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [classId, date, period]);

  const fullRoster = [...roster, ...extraStudents];

  function addExtraStudent(id: string) {
    if (!id || fullRoster.some((s) => s.id === id)) {
      setExtraPickerId("");
      return;
    }
    fetch(`/api/students/${id}`)
      .then((r) => r.json())
      .then((data: { student: { id: string; name: string } }) => {
        setExtraStudents((cur) => [...cur, { id: data.student.id, name: data.student.name }]);
        setPerStudent((cur) => ({ ...cur, [id]: blankPerStudent() }));
      });
    setExtraPickerId("");
  }

  function removeExtraStudent(id: string) {
    setExtraStudents((cur) => cur.filter((s) => s.id !== id));
    setPerStudent((cur) => {
      const next = { ...cur };
      delete next[id];
      return next;
    });
  }

  function toggleSubject(name: string) {
    setSubjects((cur) => (cur.includes(name) ? cur.filter((s) => s !== name) : [...cur, name]));
  }

  function toggleFlag(studentId: string, key: "vocabFail" | "homeworkIncomplete" | "absent" | "late") {
    setPerStudent((cur) => {
      const nextValue = !cur[studentId]?.[key];
      const next = { ...cur[studentId], [key]: nextValue };
      // 결석과 지각은 동시에 켜질 수 없는 출결 상태라, 한쪽을 체크하면 다른
      // 한쪽은 자동으로 꺼진다.
      if (nextValue && key === "absent") next.late = false;
      if (nextValue && key === "late") next.absent = false;
      return { ...cur, [studentId]: next };
    });
  }

  function setIndividualNotice(studentId: string, value: string) {
    setPerStudent((cur) => ({ ...cur, [studentId]: { ...cur[studentId], individualNotice: value } }));
  }

  function toggleNoticeOpen(studentId: string) {
    setOpenNoticeIds((cur) => {
      const next = new Set(cur);
      if (next.has(studentId)) next.delete(studentId);
      else next.add(studentId);
      return next;
    });
  }

  // 항목 종류(열)를 한 번만 추가하면 모든 학생 행에 같은 입력칸이 뜬다 —
  // 학생마다 항목을 따로 고르지 않아도 되게 하는 게 핵심.
  function addScoreType(raw: string) {
    const name = raw.trim();
    if (!name) return;
    setScoreTypes((cur) => (cur.includes(name) ? cur : [...cur, name]));
    setScoreTypeInput("");
  }

  function removeScoreType(name: string) {
    setScoreTypes((cur) => cur.filter((t) => t !== name));
    setPerStudent((cur) => {
      const next: typeof cur = {};
      for (const [sid, v] of Object.entries(cur)) next[sid] = { ...v, scores: v.scores.filter((s) => s.type !== name) };
      return next;
    });
  }

  // 메모리(단어 앱) 단어시험 점수 가져오기 — 연결된 학생만 채운다. 연결은 선생님이 확인해야 저장된다.
  async function loadMemoryScores() {
    setMemoryLoading(true);
    setMemoryMsg(null);
    try {
      const students = fullRoster.map((s) => ({ id: s.id, name: s.name }));
      const res = await fetch(`/api/memory-scores?date=${encodeURIComponent(date)}&students=${encodeURIComponent(JSON.stringify(students))}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "메모리에서 점수를 가져오지 못했습니다.");
      if (!data.enabled) throw new Error("메모리 연동이 설정되지 않았습니다.");
      const rows = data.rows as MemoryImportRow[];
      setMemoryRows(rows);
      setMemoryStudents(data.memoryStudents as MemoryStudent[]);
      applyMemoryScores(rows);
      const filled = rows.filter((r) => r.main || r.retake).length;
      const unlinked = rows.filter((r) => !r.memoryStudentId).length;
      setMemoryMsg(`${filled}명 점수를 채웠습니다.${unlinked ? ` 연결이 안 된 학생 ${unlinked}명은 아래에서 확인해 주세요.` : ""}`);
    } catch (e) {
      setMemoryMsg((e as Error).message);
    } finally {
      setMemoryLoading(false);
    }
  }

  function applyMemoryScores(rows: MemoryImportRow[]) {
    const withScore = rows.filter((r) => r.main || r.retake);
    if (withScore.length === 0) return;
    if (withScore.some((r) => r.main)) addScoreType("단어테스트");
    if (withScore.some((r) => r.retake)) addScoreType("단어재시험");
    setPerStudent((cur) => {
      const next = { ...cur };
      for (const r of withScore) {
        const student = next[r.studentId] ?? blankPerStudent();
        let scores = student.scores;
        const put = (type: string, raw: string) => {
          scores = scores.some((s) => s.type === type) ? scores.map((s) => (s.type === type ? { type, raw } : s)) : [...scores, { type, raw }];
        };
        if (r.main) put("단어테스트", r.main.raw);
        if (r.retake) put("단어재시험", r.retake.raw);
        // 이미 저장된 기록이 잠겨 있으면 단어X(재시험) 표시는 건드리지 않는다.
        const vocabFail = !isLocked && r.main ? !r.main.passed : student.vocabFail;
        next[r.studentId] = { ...student, scores, vocabFail };
      }
      return next;
    });
  }

  async function linkMemoryStudent(studentId: string, memoryStudentId: string) {
    const res = await fetch("/api/memory-scores", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ studentId, memoryStudentId }),
    });
    if (!res.ok) {
      setMemoryMsg((await res.json().catch(() => ({}))).error ?? "연결을 저장하지 못했습니다.");
      return false;
    }
    return true;
  }

  async function confirmMemoryLinks(pairs: { studentId: string; memoryStudentId: string }[]) {
    setMemoryLoading(true);
    for (const p of pairs) if (!(await linkMemoryStudent(p.studentId, p.memoryStudentId))) break;
    setMemoryLoading(false);
    await loadMemoryScores();
  }

  function getScore(studentId: string, type: string): ScoreEntry {
    return perStudent[studentId]?.scores.find((s) => s.type === type) ?? { type, raw: "" };
  }

  function setScoreRaw(studentId: string, type: string, raw: string) {
    // 숫자/슬래시 자유입력은 그대로 두고, "미응시"를 한 글자씩 입력해가는
    // 중간 상태(및 완성형)만 예외로 통과시킨다 — 그 밖의 텍스트는 기존처럼
    // 숫자/슬래시만 남긴다("개별 안내사항"이 이미 자유 텍스트 칸이라
    // 여기를 더 열어줄 필요는 없다).
    const cleaned = raw !== "" && "미응시".startsWith(raw) ? raw : raw.replace(/[^0-9/]/g, "").slice(0, 7);
    setPerStudent((cur) => {
      const student = cur[studentId] ?? blankPerStudent();
      const idx = student.scores.findIndex((s) => s.type === type);
      const updated = { type, raw: cleaned };
      const scores = idx >= 0 ? student.scores.map((s, i) => (i === idx ? updated : s)) : [...student.scores, updated];
      return { ...cur, [studentId]: { ...student, scores } };
    });
  }

  // 저장 직전에만 서버가 쓰는 {type, correct, total} 모양으로 바꾼다 —
  // "8/10"을 슬래시로 나누고, 슬래시가 없으면(아직 전체개수를 안 쓴 경우)
  // total은 빈 값으로 둔다.
  function scoresToServer(scores: ScoreEntry[]): { type: string; correct: string; total: string }[] {
    return scores
      .filter((s) => s.raw.trim() !== "")
      .map((s) => {
        const [correct, total] = s.raw.split("/");
        return { type: s.type, correct: correct ?? "", total: total ?? "" };
      });
  }

  function handleOpenPreview() {
    setDone(false);
    setError(null);
    setShowPreview(true);
  }

  async function actuallySave(briefingTexts?: Record<string, string>): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
    const isEdit = !!existingProgressId;
    // 같은 반을 같은 날 여러 교시로 나눠 기록할 때, 교시를 잘못 고르거나
    // 안 고르면 조회가 다른 교시(또는 "교시 구분 없음")의 기존 기록을 찾아와
    // 조용히 편집 모드로 바뀐다 — 그 상태로 저장을 누르면 새 기록이 아니라
    // 기존 기록이 통째로 덮어써지므로, 편집 모드로 저장할 때는 어떤 교시의
    // 어떤 기록을 덮어쓰는지 짚어주고 한 번 더 확인받는다.
    if (isEdit) {
      const periodLabel = period || "교시 구분 없음";
      const className = selectedClassName || manualClassName.trim() || "이 반";
      const ok = window.confirm(
        `${date} ${className} (${periodLabel})에 이미 저장된 기록이 있습니다.\n저장하면 그 기존 기록을 덮어씁니다 — 교시를 잘못 고른 건 아닌지 확인해주세요.\n계속할까요?`
      );
      if (!ok) return { ok: false, cancelled: true };
    }
    try {
      const perStudentForServer = Object.fromEntries(
        Object.entries(perStudent).map(([id, f]) => [id, { ...f, scores: scoresToServer(f.scores) }])
      );
      const res = await fetch("/api/class-record", {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(isEdit ? { progressId: existingProgressId } : {}),
          classId: classId || undefined,
          manualClassName: classId ? undefined : manualClassName.trim() || undefined,
          date,
          period: period || undefined,
          subjects,
          progress,
          homework,
          nextAssignment,
          notice,
          perStudent: perStudentForServer,
          ...(isEdit ? {} : { briefingTexts, reviewDays: reviewDays ? Number(reviewDays) : undefined }),
          extraStudentIds: extraStudents.map((s) => s.id),
        }),
      });
      const data = await res.json();
      if (!res.ok) return { ok: false, error: data.error ?? "저장에 실패했습니다." };
      setDone(true);
      setSavedKey(recordKey);
      setRecordStatusTick((t) => t + 1);
      maybeOpenReview();
      return { ok: true };
    } catch {
      return { ok: false, error: "네트워크 오류가 발생했습니다." };
    }
  }

  async function handleDirectSave() {
    // 편집(기존 기록 불러온 상태) 저장은 actuallySave 안에서 교시를 짚어주는
    // 전용 확인을 이미 거치므로, 여기서는 새 기록 저장일 때만 일반 확인을 묻는다.
    if (!existingProgressId && !confirmSave()) return;
    setError(null);
    setDone(false);
    setSaving(true);
    const res = await actuallySave();
    setSaving(false);
    if (!res.ok && !res.cancelled) setError(res.error ?? "저장에 실패했습니다.");
  }

  // 이미 저장된 기록이라 전체 저장(handleDirectSave)이 잠긴 강사도, 점수만은
  // 이 별도 경로로 바로 저장할 수 있다 — /api/class-record/scores는 성취사항
  // 외의 필드를 전혀 건드리지 않아 원장/행정 권한 체크가 없다.
  async function handleSaveScoresOnly() {
    if (!existingProgressId) return;
    setError(null);
    setScoresSaved(false);
    setSavingScores(true);
    try {
      const res = await fetch("/api/class-record/scores", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          progressId: existingProgressId,
          scores: Object.fromEntries(Object.entries(perStudent).map(([id, f]) => [id, scoresToServer(f.scores)])),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "점수 저장에 실패했습니다.");
        return;
      }
      setScoresSaved(true);
    } catch {
      setError("네트워크 오류로 점수를 저장하지 못했습니다.");
    } finally {
      setSavingScores(false);
    }
  }

  const selectedClassName = stripClassSuffix(classes.find((c) => c.id === classId)?.name ?? "");
  const hasClass = !!classId || !!manualClassName.trim();
  const isLocked = !!existingProgressId && !canEditExisting;
  const justSaved = savedKey === recordKey;
  const canSave = hasClass && (classId ? fullRoster.length > 0 : true) && !saving && !isLocked && !justSaved;

  return (
    <>
      <form className="card" onSubmit={(e) => e.preventDefault()}>
        <h2>오늘 수업 기록 <span className="title-lab-tag">(실험실)</span></h2>
        {existingProgressId && isLocked && (
          <p className="muted" style={{ marginTop: -4, color: "#b91c1c" }}>
            이미 저장된 <strong>{period || "교시 구분 없음"}</strong> 기록입니다. 진도/출결 등은 원장/행정만 수정할 수
            있어요 — 내용을 고칠 일이 있으면 원장/행정에게 요청해주세요.
            {" "}테스트/과제 점수는 아래 표에서 바로 입력하고{" "}
            <button
              type="button"
              className="secondary"
              disabled={savingScores}
              onClick={handleSaveScoresOnly}
              style={{ padding: "2px 10px", fontSize: 12 }}
            >
              {savingScores ? "저장 중..." : "점수만 저장"}
            </button>
            {" "}버튼으로 저장하면 됩니다.
            {scoresSaved && <span style={{ color: "#1a7f3c", fontWeight: 600 }}> 저장됐습니다.</span>}
          </p>
        )}
        {existingProgressId && !isLocked && (
          <p className="muted" style={{ marginTop: -4, color: "#b45309" }}>
            이미 저장된 <strong>{period || "교시 구분 없음"}</strong> 기록을 불러왔습니다 — 수정 후 저장하면 기존 기록을
            덮어씁니다. 다른 교시를 기록하려면 위 "교시"를 먼저 맞게 골라주세요.
          </p>
        )}

        <div className="class-record-layout">
          <div>
            <label htmlFor="date">날짜</label>
            <input id="date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required />

            {/* 마우스 동선 최소화: 학교급 필터 → 반 버튼 → 교시 버튼을 붙여 두고, 드롭다운 대신 한 번 클릭으로 고른다. */}
            <label>반</label>
            <input
              type="search"
              value={studentQuery}
              onChange={(e) => setStudentQuery(e.target.value)}
              placeholder="반 이름 또는 학생 이름으로 검색 (예: 중2A, 김정아)"
              style={{ marginBottom: 6 }}
            />
            {studentQuery.trim() && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                {studentHits.flatMap((st) =>
                  st.classIds
                    .map((cid) => classes.find((c) => c.id === cid))
                    .filter((c): c is ClassOption => !!c)
                    .map((c) => (
                      <button
                        key={`${st.id}-${c.id}`}
                        type="button"
                        className="secondary"
                        style={{ padding: "4px 10px", fontSize: 13 }}
                        onClick={() => {
                          setClassId(c.id);
                          setManualClassName("");
                          setStudentQuery("");
                          setPickerOpen(false);
                        }}
                      >
                        {st.name} → {recordStatusLabel(recordStatus[c.id])}
                        {stripClassSuffix(c.name)}
                      </button>
                    ))
                )}
                {studentHits.every((st) => !st.classIds.some((cid) => classes.some((c) => c.id === cid))) && (
                  <span className="muted" style={{ fontSize: 13 }}>반이 배정된 학생을 찾지 못했습니다.</span>
                )}
              </div>
            )}
            {classId && !pickerOpen && !studentQuery.trim() ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button type="button" role="radio" aria-checked style={{ padding: "4px 12px", fontSize: 14 }}>
                  {(() => {
                    const c = classes.find((x) => x.id === classId);
                    return c ? `${recordStatusLabel(recordStatus[c.id])}${stripClassSuffix(c.name)}` : "선택한 반";
                  })()}
                </button>
                <button type="button" className="secondary" style={{ padding: "4px 10px", fontSize: 13 }} onClick={() => setPickerOpen(true)}>
                  다른 반 고르기
                </button>
              </div>
            ) : (
            <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 600, margin: 0 }}>
                <input type="checkbox" checked={onlyDayClasses} onChange={(e) => setOnlyDayClasses(e.target.checked)} />
                {weekday}요일 수업 반만 ({dayVisible.length})
              </label>
              {SCHOOL_LEVELS.map((lv) => (
                <label key={lv} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 400, margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={levelFilter.includes(lv)}
                    onChange={(e) =>
                      setLevelFilter((cur) => (e.target.checked ? [...cur, lv] : cur.filter((x) => x !== lv)))
                    }
                  />
                  {lv} ({classes.filter((c) => (includeExamClasses || c.type !== "시험대비") && schoolLevelOf(c.name) === lv).length})
                </label>
              ))}
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 400, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={includeExamClasses}
                  onChange={(e) => setIncludeExamClasses(e.target.checked)}
                />
                시험대비반 포함
              </label>
            </div>
            <div
              id="class"
              role="radiogroup"
              style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6, maxHeight: 200, overflowY: "auto" }}
            >
              {visibleClasses.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-checked={c.id === classId}
                  className={c.id === classId ? undefined : "secondary"}
                  style={{ padding: "4px 10px", fontSize: 13 }}
                  onClick={() => {
                    setClassId(c.id);
                    setManualClassName("");
                    setStudentQuery("");
                    setPickerOpen(false);
                  }}
                >
                  {`${recordStatusLabel(recordStatus[c.id])}${c.type === "시험대비" ? `[시험대비] ${stripClassSuffix(c.name)}` : stripClassSuffix(c.name)}`}
                </button>
              ))}
              {visibleClasses.length === 0 && (
                <span className="muted" style={{ fontSize: 13 }}>
                  {onlyDayClasses ? `${weekday}요일에 수업이 잡힌 반이 없습니다. 위 "${weekday}요일 수업 반만"을 끄면 전체 반이 보입니다.` : "해당하는 반이 없습니다."}
                </span>
              )}
            </div>
            </>
            )}
            {classId && (
              <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>
                {recordStatus[classId]?.length
                  ? `✅ ${date} 기록 있음 (${recordStatus[classId].map((p) => p || "교시 구분 없음").join(", ")})`
                  : `⬜ ${date} 기록 없음`}
              </p>
            )}

            <label htmlFor="period">교시 (같은 반을 같은 날 여러 선생님이 교시로 나눠 들어갈 때만 선택)</label>
            <div id="period" role="radiogroup" style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 4 }}>
              {["", ...PERIOD_OPTIONS].map((p) => (
                <label key={p || "none"} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, fontWeight: 400, margin: 0 }}>
                  <input type="radio" name="period" value={p} checked={period === p} onChange={() => setPeriod(p)} />
                  {p || "교시 구분 없음"}
                  {(p ? periodRecords.some((r) => r.period === p) : recordStatus[classId]?.includes("")) && " ✅"}
                </label>
              ))}
            </div>
            {(period || periodRecords.length > 0) && (() => {
              const recorded = new Set(periodRecords.map((r) => r.period));
              const others = periodRecords.filter((r) => r.period !== period).map((r) => r.period);
              return (
                <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>
                  기록여부:{" "}
                  {PERIOD_OPTIONS.map((p) => `${p} ${recorded.has(p) ? "✅" : p === period ? "✏️작성중" : "⬜미기록"}`).join(" · ")}
                  {period && others.length > 0 && (
                    <> — 브리핑은 {[...others, period].sort().join("·")} 통합으로 만들어집니다.</>
                  )}
                </p>
              );
            })()}

            <label htmlFor="manualClass">반이름 직접입력 (목록에 없는 반일 때)</label>
            <input
              id="manualClass"
              type="text"
              value={manualClassName}
              onChange={(e) => {
                setManualClassName(e.target.value);
                if (e.target.value) setClassId("");
              }}
              placeholder="예: 고3 E반"
            />

            <fieldset disabled={isLocked} style={{ border: 0, padding: 0, margin: 0 }}>
            <label>수업과목</label>
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 4 }}>
              {SUBJECT_OPTIONS.map((s) => (
                <label key={s} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, margin: 0 }}>
                  <input type="checkbox" checked={subjects.includes(s)} onChange={() => toggleSubject(s)} />
                  {s}
                </label>
              ))}
            </div>

            <label htmlFor="progress">진도</label>
            <textarea id="progress" rows={2} value={progress} onChange={(e) => setProgress(e.target.value)} required />

            <label htmlFor="homework">과제</label>
            <textarea id="homework" rows={2} value={homework} onChange={(e) => setHomework(e.target.value)} />

            <label htmlFor="nextAssignment">다음시간 테스트</label>
            <textarea
              id="nextAssignment"
              rows={2}
              value={nextAssignment}
              onChange={(e) => setNextAssignment(e.target.value)}
            />

            <label htmlFor="notice">전달사항</label>
            <input id="notice" type="text" value={notice} onChange={(e) => setNotice(e.target.value)} />

            {!existingProgressId && (
              <>
                <label htmlFor="reviewDays">복습 주기 (일 — 오늘 진도를 며칠 뒤 복습 알림으로 등록할지)</label>
                <input
                  id="reviewDays"
                  type="text"
                  inputMode="numeric"
                  placeholder="예: 7 (비우면 복습 등록 안 함)"
                  value={reviewDays}
                  onChange={(e) => setReviewDays(e.target.value.replace(/\D/g, ""))}
                />
              </>
            )}

            {error && <p className="error-text">{error}</p>}
            {justSaved ? (
              <p className="success-box" style={{ marginTop: 12 }}>
                ✅ 기록됨 — 저장한 내용을 그대로 두었습니다. 미리보기로 브리핑을 다시 보고 복사할 수 있어요.
              </p>
            ) : (
              done && <p className="success-box" style={{ marginTop: 12 }}>저장됐습니다.</p>
            )}

            <div style={{ marginTop: 16, display: "flex", gap: 8 }}>
              <button
                type="button"
                className="secondary"
                onClick={handleOpenPreview}
                disabled={!classId || fullRoster.length === 0}
              >
                미리보기
              </button>
              <button
                type="button"
                onClick={handleDirectSave}
                disabled={!canSave}
              >
                {saving ? "저장 중..." : justSaved ? "✅ 기록됨" : existingProgressId ? "수정 저장" : "저장"}
              </button>
            </div>
            </fieldset>
          </div>

          {/* 예전엔 이 패널 전체를 <fieldset disabled={isLocked}>로 한 번에 잠갔는데,
              그러면 새로 추가한 테스트/과제 점수 입력칸까지 함께 잠겨(브라우저가
              disabled input에는 아예 포커스/타이핑을 안 받음) 강사가 이미 저장된
              오늘 기록에 점수를 나중에 채워 넣을 수 없었다("숫자 입력이 안됨" 버그
              원인). 잠금 사유(출결/단어미통과/과제미완료 같은 확정된 값을 실수로
              덮어쓰는 사고 방지)와 무관한 점수 입력은 항상 열어두고, 그 사유에
              해당하는 컨트롤에만 disabled={isLocked}를 개별로 건다. */}
          <div>
            <label>학생별 체크 ({selectedClassName || "반 선택"})</label>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", margin: "6px 0 10px" }}>
              <span className="muted" style={{ fontSize: 12 }}>오늘 테스트/과제 항목:</span>
              {scoreTypes.map((t) => (
                <span key={t} className="score-type-chip">
                  {t}
                  <button type="button" onClick={() => removeScoreType(t)} aria-label={`${t} 항목 제거`}>
                    ×
                  </button>
                </span>
              ))}
              {SCORE_TYPE_SUGGESTIONS.filter((t) => !scoreTypes.includes(t)).map((t) => (
                <button key={t} type="button" className="score-type-suggest" onClick={() => addScoreType(t)}>
                  + {t}
                </button>
              ))}
              <input
                type="text"
                value={scoreTypeInput}
                onChange={(e) => setScoreTypeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addScoreType(scoreTypeInput);
                  }
                }}
                placeholder="직접입력 후 Enter"
                style={{ width: 110, padding: "3px 6px", fontSize: 12 }}
              />
            </div>
            <p className="muted" style={{ fontSize: 11, marginTop: -4, marginBottom: 8 }}>
              형식: 맞은개수/전체개수 (예: 0/0) · 시험을 안 봤으면 "미응시"라고 입력하세요.
            </p>

            {fullRoster.length > 0 && (
              <div style={{ margin: "0 0 10px" }}>
                <button type="button" className="secondary" disabled={memoryLoading} onClick={loadMemoryScores}>
                  {memoryLoading ? "메모리 확인 중..." : "메모리에서 단어 점수 가져오기"}
                </button>
                {memoryMsg && <span className="muted" style={{ fontSize: 12, marginLeft: 8 }}>{memoryMsg}</span>}
                {memoryRows && memoryRows.some((r) => !r.memoryStudentId) && (() => {
                  const unlinked = memoryRows.filter((r) => !r.memoryStudentId);
                  const nameOf = (id: string) => fullRoster.find((s) => s.id === id)?.name ?? id;
                  const sure = unlinked.filter((r) => r.candidates.length === 1);
                  return (
                    <div style={{ marginTop: 8, padding: 10, border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", fontSize: 13 }}>
                      <p className="muted" style={{ margin: "0 0 6px", fontSize: 12 }}>
                        메모리 학생 연결 확인 — 한 번 연결하면 다음부터는 자동으로 점수가 채워집니다.
                      </p>
                      {sure.length > 0 && (
                        <button
                          type="button"
                          disabled={memoryLoading}
                          style={{ marginBottom: 8 }}
                          onClick={() => confirmMemoryLinks(sure.map((r) => ({ studentId: r.studentId, memoryStudentId: r.candidates[0].id })))}
                        >
                          이름이 같은 {sure.length}명 모두 연결
                        </button>
                      )}
                      {unlinked.map((r) => {
                        const options = r.candidates.length > 0 ? r.candidates : memoryStudents;
                        const picked = memoryPick[r.studentId] ?? (r.candidates.length === 1 ? r.candidates[0].id : "");
                        return (
                          <div key={r.studentId} style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4 }}>
                            <span style={{ minWidth: 70 }}>{nameOf(r.studentId)}</span>
                            <select
                              value={picked}
                              onChange={(e) => setMemoryPick((cur) => ({ ...cur, [r.studentId]: e.target.value }))}
                              style={{ fontSize: 12, padding: "2px 4px" }}
                            >
                              <option value="">{r.candidates.length === 0 ? "같은 이름 없음 — 직접 선택" : "선택"}</option>
                              {options.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.name} ({m.className || "반 없음"})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="secondary"
                              disabled={!picked || memoryLoading}
                              style={{ fontSize: 12, padding: "2px 8px" }}
                              onClick={() => confirmMemoryLinks([{ studentId: r.studentId, memoryStudentId: picked }])}
                            >
                              연결
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            )}

            {loadingRoster && <p className="muted">명단 불러오는 중...</p>}
            {!loadingRoster && roster.length === 0 && extraStudents.length === 0 && (
              <p className="muted">이 반에 등록된 학생이 없습니다.</p>
            )}
            {!loadingRoster && fullRoster.length > 0 && (
              <div className="roster-table-wrap">
                <table className="roster-table">
                  <thead>
                    <tr>
                      <th>학생</th>
                      <th>결석</th>
                      <th>지각</th>
                      <th>단어X</th>
                      <th>과제X</th>
                      {scoreTypes.map((t) => (
                        <th key={t}>{t}</th>
                      ))}
                      <th>메모</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {fullRoster.map((s) => {
                      const isExtra = extraStudents.some((e) => e.id === s.id);
                      const flags = perStudent[s.id];
                      const noticeOpen = openNoticeIds.has(s.id) || !!flags?.individualNotice;
                      return (
                        <Fragment key={s.id}>
                          <tr>
                            <td>
                              {s.name}
                              {isExtra && <span className="badge" style={{ marginLeft: 6 }}>다른반</span>}
                            </td>
                            <td>
                              <button
                                type="button"
                                disabled={isLocked}
                                className={`roster-chip ${flags?.absent ? "is-on" : ""}`}
                                onClick={() => toggleFlag(s.id, "absent")}
                              >
                                결석
                              </button>
                            </td>
                            <td>
                              <button
                                type="button"
                                disabled={isLocked}
                                className={`roster-chip ${flags?.late ? "is-on" : ""}`}
                                onClick={() => toggleFlag(s.id, "late")}
                              >
                                지각
                              </button>
                            </td>
                            <td>
                              <button
                                type="button"
                                disabled={isLocked}
                                className={`roster-chip ${flags?.vocabFail ? "is-on" : ""}`}
                                onClick={() => toggleFlag(s.id, "vocabFail")}
                              >
                                단어X
                              </button>
                            </td>
                            <td>
                              <button
                                type="button"
                                disabled={isLocked}
                                className={`roster-chip ${flags?.homeworkIncomplete ? "is-on" : ""}`}
                                onClick={() => toggleFlag(s.id, "homeworkIncomplete")}
                              >
                                과제X
                              </button>
                            </td>
                            {scoreTypes.map((t) => {
                              const score = getScore(s.id, t);
                              return (
                                <td key={t}>
                                  <input
                                    type="text"
                                    inputMode="text"
                                    className="roster-score-input"
                                    value={score.raw}
                                    onChange={(e) => setScoreRaw(s.id, t, e.target.value)}
                                    placeholder="0/0"
                                    aria-label={`${s.name} ${t} 점수 (맞은/전체, 예: 0/0, 미응시면 미응시라고 입력)`}
                                    autoComplete="off"
                                    data-lpignore="true"
                                    data-1p-ignore="true"
                                    data-bwignore="true"
                                  />
                                </td>
                              );
                            })}
                            <td>
                              <button
                                type="button"
                                disabled={isLocked}
                                className={`roster-notice-btn ${flags?.individualNotice ? "has-content" : ""}`}
                                onClick={() => toggleNoticeOpen(s.id)}
                              >
                                {flags?.individualNotice ? "메모 있음" : "+ 메모"}
                              </button>
                            </td>
                            <td>
                              {isExtra && (
                                <button
                                  type="button"
                                  disabled={isLocked}
                                  className="secondary"
                                  onClick={() => removeExtraStudent(s.id)}
                                  style={{ padding: "2px 8px", fontSize: 11 }}
                                >
                                  제거
                                </button>
                              )}
                            </td>
                          </tr>
                          {noticeOpen && (
                            <tr className="roster-notice-row">
                              <td colSpan={7 + scoreTypes.length}>
                                <textarea
                                  rows={2}
                                  disabled={isLocked}
                                  placeholder="개별 안내사항"
                                  value={flags?.individualNotice ?? ""}
                                  onChange={(e) => setIndividualNotice(s.id, e.target.value)}
                                  style={{ width: "100%", fontSize: 12 }}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <fieldset disabled={isLocked} style={{ border: 0, padding: 0, margin: "12px 0 0" }}>
              <StudentPicker studentId={extraPickerId} onChange={addExtraStudent} label="다른 반 학생 호출 (개별 기록 추가)" allowEmpty />
            </fieldset>
          </div>
        </div>
      </form>

      {showPreview && (
        <DailyBriefingPreviewModal
          draft={{
            date,
            classId,
            className: selectedClassName,
            subjects,
            progress,
            homework,
            nextAssignment,
            notice,
            roster: fullRoster,
            perStudent,
            periodSections: period
              ? [
                  ...periodRecords.filter((r) => r.period !== period),
                  { period, subjects, progress, homework, nextAssignment, notice },
                ].sort((a, b) => a.period.localeCompare(b.period))
              : undefined,
          }}
          classes={classes}
          alreadySaved={justSaved}
          onClose={() => setShowPreview(false)}
          onSave={actuallySave}
        />
      )}

      {reviewItems && (
        <AbsenceReviewModal
          items={reviewItems}
          onClose={() => setReviewItems(null)}
          onChanged={() => {
            fetch(`/api/absence-review?date=${encodeURIComponent(date)}`)
              .then((r) => r.json())
              .then((data: { items: AbsenceReviewItem[] }) => setReviewItems(data.items ?? []));
          }}
        />
      )}
    </>
  );
}

function AdminInputForm() {
  const [type, setType] = useState("결석예정");
  const [studentId, setStudentId] = useState("");
  const [startDate, setStartDate] = useState(todayStr());
  const [endDate, setEndDate] = useState("");
  const [content, setContent] = useState("");
  const [owner, setOwner] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isAbsence = type === "결석예정";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmSave()) return;
    setError(null);
    setSaving(true);
    setDone(false);
    try {
      const res = await fetch("/api/admin-input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type,
          studentId,
          content,
          startDate,
          endDate: isAbsence ? endDate : undefined,
          owner,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "저장에 실패했습니다.");
        return;
      }
      setDone(true);
      setContent("");
      setEndDate("");
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={handleSubmit}>
      <h2>결석예정 / 긴급상담요청 <span className="title-lab-tag">(실험실)</span></h2>

      <label htmlFor="type">유형</label>
      <select id="type" value={type} onChange={(e) => setType(e.target.value)}>
        <option value="결석예정">결석예정</option>
        <option value="긴급상담요청">긴급상담요청</option>
      </select>

      <StudentPicker studentId={studentId} onChange={setStudentId} label="대상학생" />

      <StaffPicker value={owner} onChange={setOwner} label="담당자 (처리해야 할 사람, 선택)" />

      {isAbsence ? (
        <div className="field-row">
          <div>
            <label htmlFor="startDate">시작일</label>
            <input id="startDate" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
          </div>
          <div>
            <label htmlFor="endDate">종료일</label>
            <input id="endDate" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} min={startDate} />
          </div>
        </div>
      ) : (
        <>
          <label htmlFor="startDate2">날짜</label>
          <input id="startDate2" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
        </>
      )}

      <label htmlFor="content">내용</label>
      <textarea id="content" value={content} onChange={(e) => setContent(e.target.value)} required />

      {error && <p className="error-text">{error}</p>}
      {done && <p className="success-box" style={{ marginTop: 12 }}>저장됐습니다.</p>}

      <div style={{ marginTop: 16 }}>
        <button type="submit" disabled={saving || !content || !studentId}>
          {saving ? "저장 중..." : "저장"}
        </button>
      </div>
    </form>
  );
}

function CounselingForm() {
  const [studentId, setStudentId] = useState("");
  const [counselor, setCounselor] = useState("");
  const [date, setDate] = useState(todayStr());
  const [transcript, setTranscript] = useState("");
  const [summary, setSummary] = useState("");
  const [followUp, setFollowUp] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmSave()) return;
    setError(null);
    setSaving(true);
    setDone(false);
    try {
      const res = await fetch("/api/counseling", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId, counselor, date, transcript, summary, followUp }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "저장에 실패했습니다.");
        return;
      }
      setDone(true);
      setTranscript("");
      setSummary("");
      setFollowUp("");
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={handleSubmit}>
      <h2>상담일지 등록 <span className="title-lab-tag">(실험실)</span></h2>
      <p className="muted">전사내용(원본)과 상담내용(요약)을 나눠서 입력합니다.</p>

      <StudentPicker studentId={studentId} onChange={setStudentId} />

      <div className="field-row">
        <StaffPicker value={counselor} onChange={setCounselor} />
        <div>
          <label htmlFor="counselingDate">날짜</label>
          <input id="counselingDate" type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </div>
      </div>

      <label htmlFor="transcript">전사내용 (원본, 길게 작성 가능)</label>
      <textarea id="transcript" value={transcript} onChange={(e) => setTranscript(e.target.value)} style={{ minHeight: 140 }} />

      <label htmlFor="summary">상담내용 (요약)</label>
      <textarea id="summary" value={summary} onChange={(e) => setSummary(e.target.value)} required />

      <label htmlFor="followUp">후속조치</label>
      <textarea id="followUp" value={followUp} onChange={(e) => setFollowUp(e.target.value)} />

      {error && <p className="error-text">{error}</p>}
      {done && <p className="success-box" style={{ marginTop: 12 }}>저장됐습니다.</p>}

      <div style={{ marginTop: 16 }}>
        <button type="submit" disabled={saving || !studentId || !summary}>
          {saving ? "저장 중..." : "저장"}
        </button>
      </div>
    </form>
  );
}

const EVAL_REASONS = ["누적결석 3회", "단어미통과 3회", "성적하락"];

function StudentInfoForm() {
  const [studentId, setStudentId] = useState("");
  const [enrolledAt, setEnrolledAt] = useState("");
  const [tuitionDay, setTuitionDay] = useState("");
  const [learningLevel, setLearningLevel] = useState("");
  const [action, setAction] = useState("");
  const [actionOwner, setActionOwner] = useState("");
  const [actionAlarmDate, setActionAlarmDate] = useState("");
  const [evalReasons, setEvalReasons] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleReason(reason: string) {
    setEvalReasons((cur) => {
      const next = cur.includes(reason) ? cur.filter((r) => r !== reason) : [...cur, reason];
      return next;
    });
  }

  useEffect(() => {
    if (evalReasons.length === 0) return;
    if (!actionAlarmDate) setActionAlarmDate(todayStr());
  }, [evalReasons, actionAlarmDate]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmSave()) return;
    setError(null);
    setSaving(true);
    setDone(false);
    try {
      const combinedAction = [action, ...evalReasons].filter(Boolean).join(" / ");
      const res = await fetch("/api/student-info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId,
          enrolledAt,
          tuitionDay,
          learningLevel,
          action: combinedAction,
          actionOwner,
          actionAlarmDate,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "저장에 실패했습니다.");
        return;
      }
      setDone(true);
      setEvalReasons([]);
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={handleSubmit}>
      <h2>학생 정보 업데이트 <span className="title-lab-tag">(실험실)</span></h2>
      <p className="muted">등원일 · 회비일 · 학습레벨 · 조치(알람) 입력 (행정 전용)</p>

      <StudentPicker studentId={studentId} onChange={setStudentId} />

      <label htmlFor="enrolledAt">등원일</label>
      <input id="enrolledAt" type="date" value={enrolledAt} onChange={(e) => setEnrolledAt(e.target.value)} />

      <label htmlFor="tuitionDay">회비일 (매월 며칠)</label>
      <input
        id="tuitionDay"
        type="text"
        inputMode="numeric"
        placeholder="예: 15"
        value={tuitionDay}
        onChange={(e) => setTuitionDay(e.target.value.replace(/\D/g, ""))}
      />

      <label htmlFor="learningLevel">학습레벨</label>
      <input id="learningLevel" type="text" value={learningLevel} onChange={(e) => setLearningLevel(e.target.value)} />

      <label>평가결과 (체크 시 조치에 자동 반영)</label>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 4 }}>
        {EVAL_REASONS.map((r) => (
          <label key={r} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, margin: 0 }}>
            <input type="checkbox" checked={evalReasons.includes(r)} onChange={() => toggleReason(r)} />
            {r}
          </label>
        ))}
      </div>

      <label htmlFor="action">조치</label>
      <textarea id="action" value={action} onChange={(e) => setAction(e.target.value)} />

      <StaffPicker value={actionOwner} onChange={setActionOwner} label="담당자(상담자)" />

      <label htmlFor="actionAlarmDate">조치 알람일 (이 날짜에 대시보드 "오늘의 일정"에 표시)</label>
      <input
        id="actionAlarmDate"
        type="date"
        value={actionAlarmDate}
        onChange={(e) => setActionAlarmDate(e.target.value)}
      />

      {error && <p className="error-text">{error}</p>}
      {done && <p className="success-box" style={{ marginTop: 12 }}>저장됐습니다.</p>}

      <div style={{ marginTop: 16 }}>
        <button type="submit" disabled={saving || !studentId}>
          {saving ? "저장 중..." : "저장"}
        </button>
      </div>
    </form>
  );
}

function StudentRegisterForm() {
  const [classes, setClasses] = useState<ClassOption[]>([]);
  const [editingStudentId, setEditingStudentId] = useState<string | null>(null);
  const [searchPickerId, setSearchPickerId] = useState("");
  const [loadingStudent, setLoadingStudent] = useState(false);
  const [name, setName] = useState("");
  const [school, setSchool] = useState("");
  const [grade, setGrade] = useState("");
  const [status, setStatus] = useState("재원");
  const [phone, setPhone] = useState("");
  const [parentPhone, setParentPhone] = useState("");
  const [registeredAt, setRegisteredAt] = useState(todayStr());
  const [enrolledAt, setEnrolledAt] = useState("");
  const [tuitionDay, setTuitionDay] = useState("");
  const [learningLevel, setLearningLevel] = useState("");
  const [classIds, setClassIds] = useState<string[]>([]);
  const [memo, setMemo] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/classes")
      .then((r) => r.json())
      .then(setClasses);
  }, []);

  function toggleClass(id: string) {
    setClassIds((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id]));
  }

  function resetForm() {
    setEditingStudentId(null);
    setSearchPickerId("");
    setName("");
    setSchool("");
    setGrade("");
    setStatus("재원");
    setPhone("");
    setParentPhone("");
    setRegisteredAt(todayStr());
    setEnrolledAt("");
    setTuitionDay("");
    setLearningLevel("");
    setClassIds([]);
    setMemo("");
    setError(null);
  }

  // 검색창을 다시 입력하는 동안 계속 onChange("")가 날아오는 StudentPicker의
  // 특성상, 여기서는 실제 선택(id가 있을 때)에만 반응한다 — 그래야 검색어를
  // 고치는 동안 이미 불러온 폼 내용이 매 타이핑마다 날아가지 않는다.
  async function handlePickExisting(id: string) {
    setSearchPickerId(id);
    if (!id) return;
    setLoadingStudent(true);
    setError(null);
    try {
      const res = await fetch(`/api/students/${id}`);
      const data = await res.json();
      const s = data.student;
      setEditingStudentId(s.id);
      setName(s.name ?? "");
      setSchool(s.school ?? "");
      setGrade(s.grade ?? "");
      setStatus(s.status ?? "재원");
      setPhone(s.phone ?? "");
      setParentPhone(s.parentPhone ?? "");
      setRegisteredAt(s.registeredAt ?? "");
      setEnrolledAt(s.enrolledAt ?? "");
      setTuitionDay(s.tuitionDay !== null && s.tuitionDay !== undefined ? String(s.tuitionDay) : "");
      setLearningLevel(s.learningLevel ?? "");
      setClassIds(s.classIds ?? []);
      setMemo(s.memo ?? "");
      setDone(false);
    } catch {
      setError("학생 정보를 불러오지 못했습니다.");
    } finally {
      setLoadingStudent(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmSave()) return;
    setError(null);
    setSaving(true);
    setDone(false);
    try {
      const isEdit = !!editingStudentId;
      const res = await fetch(isEdit ? `/api/students/${editingStudentId}` : "/api/students", {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          school,
          grade,
          status,
          phone,
          parentPhone,
          registeredAt,
          enrolledAt,
          tuitionDay: tuitionDay || undefined,
          learningLevel,
          classIds,
          memo,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "저장에 실패했습니다.");
        return;
      }
      if (isEdit) {
        setDone(true);
      } else {
        resetForm();
        setDone(true);
      }
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={handleSubmit}>
      <h2>학생 등록 <span className="title-lab-tag">(실험실)</span></h2>
      <p className="muted">이름으로 검색하면 기존 학생 정보를 불러와 수정할 수 있고, 검색 결과가 없으면 새로 등록됩니다.</p>

      <StudentPicker
        studentId={searchPickerId}
        onChange={handlePickExisting}
        label="학생 검색 (있으면 불러오기, 없으면 새로 등록)"
        includeInactive
      />
      {loadingStudent && <p className="muted">불러오는 중...</p>}
      {editingStudentId && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "4px 0 12px" }}>
          <p className="muted" style={{ margin: 0 }}>
            기존 학생 정보를 불러왔습니다 — 수정 후 저장하면 해당 학생 정보가 업데이트됩니다.
          </p>
          <button type="button" className="secondary" onClick={resetForm}>
            새 학생 등록으로 초기화
          </button>
        </div>
      )}

      <div className="field-row">
        <div>
          <label htmlFor="regName">이름</label>
          <input id="regName" type="text" value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div>
          <label htmlFor="regStatus">상태</label>
          <select id="regStatus" value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="field-row">
        <div>
          <label htmlFor="regSchool">학교</label>
          <input id="regSchool" type="text" value={school} onChange={(e) => setSchool(e.target.value)} />
        </div>
        <div>
          <label htmlFor="regGrade">학년</label>
          <select id="regGrade" value={grade} onChange={(e) => setGrade(e.target.value)}>
            <option value="">선택 안 함</option>
            {GRADE_OPTIONS.map((g) => (
              <option key={g} value={g}>{g}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="field-row">
        <div>
          <label htmlFor="regPhone">학생 연락처</label>
          <input id="regPhone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="010-0000-0000" />
        </div>
        <div>
          <label htmlFor="regParentPhone">학부모 연락처</label>
          <input id="regParentPhone" type="tel" value={parentPhone} onChange={(e) => setParentPhone(e.target.value)} placeholder="010-0000-0000" />
        </div>
      </div>

      <div className="field-row">
        <div>
          <label htmlFor="regRegisteredAt">등록일</label>
          <input id="regRegisteredAt" type="date" value={registeredAt} onChange={(e) => setRegisteredAt(e.target.value)} />
        </div>
        <div>
          <label htmlFor="regEnrolledAt">등원일 (첫 등원일)</label>
          <input id="regEnrolledAt" type="date" value={enrolledAt} onChange={(e) => setEnrolledAt(e.target.value)} />
        </div>
      </div>

      <div className="field-row">
        <div>
          <label htmlFor="regTuitionDay">회비일 (매월 며칠)</label>
          <input
            id="regTuitionDay"
            type="text"
            inputMode="numeric"
            placeholder="예: 15"
            value={tuitionDay}
            onChange={(e) => setTuitionDay(e.target.value.replace(/\D/g, ""))}
          />
        </div>
        <div>
          <label htmlFor="regLearningLevel">학습레벨</label>
          <input id="regLearningLevel" type="text" value={learningLevel} onChange={(e) => setLearningLevel(e.target.value)} />
        </div>
      </div>

      <label>소속반 (복수 선택 가능)</label>
      <div className="class-checkbox-grid">
        {classes.map((c) => (
          <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, margin: 0 }}>
            <input type="checkbox" checked={classIds.includes(c.id)} onChange={() => toggleClass(c.id)} />
            {stripClassSuffix(c.name)}
          </label>
        ))}
      </div>

      <label htmlFor="regMemo">메모 (추천인/특이사항 등)</label>
      <textarea id="regMemo" value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="예: 백서연 친구 소개" />

      {error && <p className="error-text">{error}</p>}
      {done && <p className="success-box" style={{ marginTop: 12 }}>저장됐습니다.</p>}

      <div style={{ marginTop: 16 }}>
        <button type="submit" disabled={saving || !name.trim()}>
          {saving ? "저장 중..." : editingStudentId ? "수정 저장" : "저장"}
        </button>
      </div>
    </form>
  );
}

function QuickScheduleCard() {
  return (
    <div className="card">
      <h2>일정 빠른등록 <span className="title-lab-tag">(실험실)</span></h2>
      <p className="muted">
        보강 · 재시 · 신입생상담/레벨체크 · 클리닉 · 신입생 첫등원 · 조치사항 · 개인 할일 — 대시보드
        "오늘의 일정"의 빠른 등록과 완전히 같은 방식으로 저장되어 서로 그대로 동기화됩니다.
      </p>
      <QuickScheduleForm />
    </div>
  );
}

type TabKey = "schedule" | "students" | "ops" | "records";

export default function InputClient({
  role,
  embedded = false,
  section,
  prefill,
}: {
  prefill?: { classId: string; date: string; period: string };
  role: string | null;
  staffId?: string | null;
  // 콘솔(/director/input?tab=...)에서는 메뉴 하나가 화면 하나다 — 탭 바 없이 그 묶음만 보여 준다.
  // 다른 묶음은 사이드바 메뉴로 간다. 없으면 옛 /input처럼 탭 바를 보여 준다.
  section?: TabKey;
  // /director/input처럼 이미 사이드바+본문 패딩이 있는 레이아웃 안에서 쓸
  // 때는 true로 넘긴다 — 기본값(false)은 옛 독립형 /input 라우트(TopBar만
  // 있고 좌측 사이드바가 없음) 그대로, .page의 max-width:1080px+margin:0
  // auto가 콘텐츠를 화면 중앙으로 밀어 사이드바 옆에 큰 여백을 만든다.
  embedded?: boolean;
}) {
  // 원장/행정은 강사·조교·행정 입력폼을 모두 볼 수 있어야 하므로, "행정 전용"
  // 폼들도 원장에게 함께 열어준다. 조교는 강사의 "오늘 수업 기록"이 아니라
  // 클리닉(코칭) 전용 폼을 쓴다 — 정규수업 진도가 아니라 1:1~1:다수 코칭이
  // 업무의 핵심이라 강사 폼을 그대로 재사용할 수 없다. 다만 결석/단어통과
  // 체크는 조교·행정도 진도 없이 바로 할 수 있어야 하므로 AttendanceCheckForm은
  // 둘 다에게 열어준다 — 같은 반/날짜 기록을 담당교사의 "오늘 수업 기록"과
  // 공유해서, 먼저 체크해두면 교사가 열었을 때 그대로 남아있고, 교사가 진도를
  // 채워 저장하면 그 시점에 브리핑이 생성된다.
  const isAdminLike = role === "행정" || role === "원장";
  const isAssistant = role === "조교";
  const [showClinicPrint, setShowClinicPrint] = useState(false);

  // 폼이 12개 가까이 한 페이지에 세로로 쌓여 있으면 원하는 폼을 찾으려고
  // 계속 스크롤해야 했다. 성격이 비슷한 폼끼리 탭으로 묶어서, 탭 전환만으로
  // 원하는 폼에 바로 도달하고 각 탭 안의 스크롤도 최소화되게 한다.
  const showStudentsTab = isAdminLike;
  const showOpsTab = isAdminLike || !isAssistant;

  const tabs = (
    [
      { key: "schedule", label: "일정 등록", show: true },
      { key: "students", label: "학생 관리", show: showStudentsTab },
      { key: "ops", label: "반 · 조교 관리", show: showOpsTab },
      { key: "records", label: "수업 · 코칭 기록", show: true },
    ] as { key: TabKey; label: string; show: boolean }[]
  ).filter((t) => t.show);

  // 좌측 사이드바 트리 메뉴("입력 > 일정 등록" 등)에서 ?tab=records 식으로
  // 특정 탭에 바로 딥링크할 수 있게 초기값만 URL에서 읽는다 — 이후 탭 전환은
  // 기존처럼 로컬 상태로만 처리(URL은 굳이 갱신하지 않음).
  const searchParams = useSearchParams();
  const initialTab = section ?? (searchParams.get("tab") as TabKey | null) ?? "schedule";
  const [tab, setTab] = useState<TabKey>(initialTab);
  const wanted = section ?? tab;
  const activeTab = tabs.some((t) => t.key === wanted) ? wanted : tabs[0].key;

  // 미입력 반 찾기에서 항목을 고르면 그 반/날짜로 기록폼을 다시 채워 넣는다
  // — key를 바꿔 ClassRecordForm을 새로 마운트시키는 방식으로, 폼 내부 상태를
  // 밖에서 직접 건드리지 않고도 초기값만 갈아끼운다.
  const [recordPrefill, setRecordPrefill] = useState<{ classId: string; date: string; period?: string; key: number } | null>(
    prefill ? { ...prefill, key: 1 } : null
  );

  return (
    <div className={embedded ? "space-y-4" : "page"}>
      {!section && (
      <div className="input-tabbar">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            className={activeTab === t.key ? "" : "secondary"}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      )}

      {activeTab === "schedule" && (
        <>
          <div className="grid-3">
            <QuickScheduleCard />
            <CounselingForm />
            <AdminInputForm />
          </div>
          <MakeupStatusCard role={role} />
        </>
      )}

      {activeTab === "students" && showStudentsTab && (
        <>
          <StudentRegisterForm />
          <StudentInfoForm />
        </>
      )}

      {activeTab === "ops" && showOpsTab && (
        <div className="grid-2">
          {isAdminLike && <ClassManageForm />}
          {isAdminLike && <ClassAssistantAssignForm />}
          {isAdminLike && <StaffScheduleForm />}
          {/* 계정 생성·비활성화·비밀번호 재설정은 원장만(서버에서도 원장만 허용) */}
          {role === "원장" && <StaffAccountTable />}
          {role === "원장" && <StaffRegisterForm />}
          {role === "원장" && <StaffResignForm />}
          {!isAssistant && <AssignClinicTaskForm />}
          {isAdminLike && (
            <div className="card">
              <h2>조교 클리닉 기록 전체 출력 <span className="title-lab-tag">(실험실)</span></h2>
              <p className="muted">
                조교가 지금까지 작성한 클리닉 기록 전체를 조교별·날짜순으로 모아 PDF로 출력합니다.
              </p>
              <button type="button" className="secondary" style={{ marginTop: 10 }} onClick={() => setShowClinicPrint(true)}>
                출력 화면 열기
              </button>
            </div>
          )}
        </div>
      )}

      {activeTab === "records" && (
        <>
          {!isAssistant && (
            <ClassRecordGapFinder onPick={(classId, date) => setRecordPrefill({ classId, date, key: Date.now() })} />
          )}
          {!isAssistant && (
            <ClassRecordForm
              key={recordPrefill?.key ?? "default"}
              canEditExisting={isAdminLike}
              initialClassId={recordPrefill?.classId}
              initialDate={recordPrefill?.date}
              initialPeriod={recordPrefill?.period}
            />
          )}
          {(isAssistant || isAdminLike) && <AttendanceCheckForm />}
          {(isAssistant || isAdminLike) && <AssistantClinicForm role={role} />}
        </>
      )}

      {showClinicPrint && <AssistantClinicPrintModal onClose={() => setShowClinicPrint(false)} />}
    </div>
  );
}
