import { noStoreFetch } from "@/lib/noStoreFetch";
import { Client } from "@notionhq/client";
import { unstable_cache, revalidateTag } from "next/cache";
import { todayKST, daysUntilKST, nowTimeKST } from "./date";
import { formatBriefingText } from "./briefingFormat";
import { buildClassBriefings, periodStatuses, type BriefingPeriodRecord, type BriefingStudentFlags, type PeriodStatus } from "./briefingMerge";
import { uploadMaterialFileToStorage, createSignedMaterialFileUrl } from "./supabaseStorage";
import {
  stripClassSuffix,
  parseWorkHours,
  serializeWorkHours,
  formatClassSchedule,
  parseDayTeachers,
  serializeDayTeachers,
  serializeAchievementScores,
  parseAchievementScores,
  achievementScoreToRaw,
  type WorkHours,
  type DayTeachers,
  type AchievementScore,
} from "./format";
import {
  type ExamPrepData,
  type ExamPrepSheet,
  type ExamPrepTemplate,
  type SchoolLevel,
  type HighData,
  type MiddleData,
  type TextSource,
  type TextCategory,
  type PracticeCategory,
  MIDDLE_PRACTICE_CATEGORIES,
  TEXT_CATEGORIES,
  MIDDLE_TEXT_CATEGORIES,
  computeCategoryBreakdown,
  computeProgress,
  defaultDataFor,
  emptyPracticeItems,
  joinTeachers,
  levelFromGrade,
  newTextSource,
  newMiddleTextSource,
  splitTeachers,
  parseNumberRange,
} from "./examPrep";
import {
  TASK_TYPE_LABELS,
  TASK_TYPE_LABEL_LIST,
  taskTypeFromLabel,
  classifyFeedback,
  isReviewOutcome,
  taskStatusOf,
  type TaskType,
  type NewTaskInput,
  type TaskStatus,
  type TaskWorkflow,
  type TaskPool,
  type TaskRef,
} from "./tasks";
import { routeTask, type StaffCandidate, type ClassInfo } from "./task-routing";
import { hashPin, verifyPin } from "./pinAuth";
import {
  dualWriteEntity,
  dualDeleteEntity,
  getDbProvider,
  getStudentReadProvider,
  branchCode,
  fireAndForget,
  pgPatchByNotionId,
  pgPatchById,
  pgInsertRow,
  pgSetNotionId,
  pgResolveRelationId,
  pgResolveRelationIds,
  getMaterialStorageProvider,
  pgGetByNotionId,
  pgPatchWhere,
  pgFindByExactColumn,
  pgArchiveByNotionId,
  pgQuery,
  pgQueryRaw,
} from "./supabaseRepo";
import {
  pgListClassesRaw,
  pgListStaff,
  pgListMyTasks,
  pgListAllOpenTasks,
  pgListPoolTasks,
  pgListReviewInbox,
  pgListCompletedToday,
  pgListTaskBoard,
  pgGetTask,
  pgHasPriorFailure,
  pgGetTaskChildren,
  pgListManuals,
  pgStudentNameMap,
  pgStaffNameMap,
  pgSearchStudents,
  pgGetStudent,
  pgListNlRosterStudents,
  classNamePgMap,
  pgGetAssistantClinicRecordsByDate,
  pgGetClinicRecordsByDate,
  pgGetRecentClinicRecords,
  type NlRosterStudent,
} from "./supabasePgRead";
import { mark } from "./timing";

const STAFF_CACHE_TAG = "staff-list";

// Server-only. Never import this file from a "use client" component.
if (typeof window !== "undefined") {
  throw new Error("lib/notion.ts must only be used on the server");
}

export const notion = new Client({ auth: process.env.NOTION_TOKEN, fetch: noStoreFetch as any });

export const DB = {
  CLASS: process.env.NOTION_DB_CLASS!,
  STUDENT: process.env.NOTION_DB_STUDENT!,
  CLASS_PROGRESS: process.env.NOTION_DB_CLASS_PROGRESS!,
  DAILY_RECORD: process.env.NOTION_DB_DAILY_RECORD!,
  BRIEFING: process.env.NOTION_DB_BRIEFING!,
  EXAM_SCORE: process.env.NOTION_DB_EXAM_SCORE!,
  COUNSELING: process.env.NOTION_DB_COUNSELING!,
  ADMIN_INBOX: process.env.NOTION_DB_ADMIN_INBOX!,
  TODO: process.env.NOTION_DB_TODO!,
  STAFF: process.env.NOTION_DB_STAFF!,
  CLINIC: process.env.NOTION_DB_CLINIC!,
  MATERIAL: process.env.NOTION_DB_MATERIAL!,
  EXAM_PREP: process.env.NOTION_DB_EXAM_PREP!,
  SCHOOL_EXAM_RANGE: process.env.NOTION_DB_SCHOOL_EXAM_RANGE!,
  SLACK_RECORDS: process.env.NOTION_SLACK_RECORDS_DB_ID!,
  // 화면녹화 AI 매뉴얼(섹션16~24)용 신규 DB — app/api/admin/setup/route.ts로
  // 한 번 생성하기 전까지는 비어있을 수 있다(다른 DB들과 달리 `!`로 단언하지
  // 않는다). lib/manuals.ts가 사용 전에 항상 존재 여부를 확인한다.
  MANUAL: process.env.NOTION_DB_MANUAL,
  MANUAL_STEP: process.env.NOTION_DB_MANUAL_STEP,
};

// ---- Property value extraction helpers ----
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Page = any;

export function getTitle(page: Page, prop: string): string {
  const arr = page.properties?.[prop]?.title ?? [];
  return arr.map((t: any) => t.plain_text).join("");
}

export function getRichText(page: Page, prop: string): string {
  const arr = page.properties?.[prop]?.rich_text ?? [];
  return arr.map((t: any) => t.plain_text).join("");
}

// Notion rich_text 블록 하나는 2000자를 넘길 수 없다 — 그보다 긴 문자열은
// 여러 블록으로 쪼개서 써야 한다(읽을 때는 getRichText가 이어붙여준다).
const NOTION_RICH_TEXT_LIMIT = 2000;
function chunkRichText(content: string): { text: { content: string } }[] {
  if (content.length <= NOTION_RICH_TEXT_LIMIT) return [{ text: { content } }];
  const chunks: { text: { content: string } }[] = [];
  for (let i = 0; i < content.length; i += NOTION_RICH_TEXT_LIMIT) {
    chunks.push({ text: { content: content.slice(i, i + NOTION_RICH_TEXT_LIMIT) } });
  }
  return chunks;
}

export function getSelect(page: Page, prop: string): string | null {
  return page.properties?.[prop]?.select?.name ?? null;
}

export function getMultiSelect(page: Page, prop: string): string[] {
  return (page.properties?.[prop]?.multi_select ?? []).map((o: any) => o.name);
}

export function getRelationIds(page: Page, prop: string): string[] {
  return (page.properties?.[prop]?.relation ?? []).map((r: any) => r.id);
}

export function getDate(page: Page, prop: string): string | null {
  return page.properties?.[prop]?.date?.start ?? null;
}

export function getCheckbox(page: Page, prop: string): boolean {
  return !!page.properties?.[prop]?.checkbox;
}

export function getNumber(page: Page, prop: string): number | null {
  return page.properties?.[prop]?.number ?? null;
}

export function getPhone(page: Page, prop: string): string | null {
  return page.properties?.[prop]?.phone_number ?? null;
}

// Rollups and formulas can themselves resolve to a number, or (for rollups)
// to an "array"/"incomplete"/"unsupported" shape. We only care about the
// number case here since every rollup in this app is a numeric average.
export function getRollupNumber(page: Page, prop: string): number | null {
  const rollup = page.properties?.[prop]?.rollup;
  if (!rollup) return null;
  if (rollup.type === "number") return rollup.number;
  return null;
}

export function getFormulaNumber(page: Page, prop: string): number | null {
  const formula = page.properties?.[prop]?.formula;
  if (!formula) return null;
  if (formula.type === "number") return formula.number;
  return null;
}

export function getCreatedBy(page: Page, prop: string): string | null {
  return page.properties?.[prop]?.created_by?.name ?? null;
}

export function getUrl(page: Page, prop: string): string | null {
  return page.properties?.[prop]?.url ?? null;
}

export function getFiles(page: Page, prop: string): { name: string; url: string }[] {
  const files = page.properties?.[prop]?.files ?? [];
  return files.map((f: any) => ({
    name: f.name ?? "파일",
    url: (f.type === "file" ? f.file?.url : f.external?.url) ?? "",
  }));
}

// ---- Domain helpers ----

// Notion caps page_size at 100 per request. This loops through start_cursor
// until has_more is false, so callers always see the full result set
// (important once a database grows past 100 rows, e.g. 150+ students).
async function queryAllPages(params: {
  data_source_id: string;
  filter?: any;
  sorts?: any;
}) {
  const results: any[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await notion.dataSources.query({
      ...params,
      page_size: 100,
      start_cursor: cursor,
    });
    results.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return results;
}

// 로그인 화면(직원 목록 조회 + PIN 확인)에서 매번 Notion을 직접 조회하면
// 요청마다 왕복 지연이 그대로 로그인 속도로 이어진다. 직원 명단/PIN은
// 자주 바뀌지 않으므로 짧은 TTL로 캐싱해 두 API가 같은 캐시를 공유하게 한다.
const getCachedStaffList = unstable_cache(
  async () => {
    const res = await notion.dataSources.query({
      data_source_id: DB.STAFF,
      page_size: 100,
    });
    return res.results.map((p: any) => ({
      id: p.id,
      name: getTitle(p, "이름"),
      role: getSelect(p, "역할"),
      pin: getRichText(p, "PIN"),
      mustChangePin: getCheckbox(p, "비번변경필요"),
      // 요일마다 근무시간이 다를 수 있어(월 14~18시, 수 16~20시 등) 압축
      // 문자열 하나(근무시간표)에 담아 저장 — parseWorkHours가 요일별
      // {start,end} 맵으로 풀어준다. 예전에 쓰던 근무요일(멀티셀렉트)/
      // 근무시작/근무종료(전체 요일 공통 한 세트)는 더는 쓰지 않는다.
      workHours: parseWorkHours(getRichText(p, "근무시간표")),
      resigned: getCheckbox(p, "퇴사"),
    }));
  },
  ["staff-list"],
  { revalidate: 30, tags: [STAFF_CACHE_TAG] }
);

// 퇴사한 직원은 로그인 화면/새 배정 목록에서 제외한다. 페이지 자체는 지우지
// 않으므로(setStaffResigned 참고) 과거에 그 직원이 작성한 기록(클리닉 등)의
// relation은 그대로 유효하고, staffNameMap()/firstRelationName으로 이름도
// 계속 정상적으로 뜬다 — 여기서 걸러지는 건 "새로 고를 수 있는 목록"뿐이다.
export async function listStaff() {
  if (getDbProvider() === "postgres") {
    const rows = await pgListStaff();
    return rows.map((r) => ({ id: r.id, name: r.name, role: r.role, workHours: parseWorkHours(r.workHoursRaw) }));
  }
  const all = await getCachedStaffList();
  return all.filter((s) => !s.resigned).map(({ id, name, role, workHours }) => ({
    id,
    name,
    role,
    workHours,
  }));
}

// 조교(주로)의 요일별 근무시간을 설정한다 — 보강/재시/클리닉 배정 시 그
// 날짜·시간에 실제로 근무하는 조교인지 확인하는 데 쓰인다. 비워두면(기본값)
// 요일/시간 제한 없이 항상 가능한 것으로 취급한다(기존 강사/원장/행정 계정과
// 호환 유지).
export async function updateStaffSchedule(staffId: string, workHours: WorkHours) {
  revalidateTag(STAFF_CACHE_TAG);
  if (getDbProvider() === "postgres") {
    await pgPatchByNotionId("STAFF", staffId, {
      work_schedule: serializeWorkHours(workHours),
      work_days: Object.keys(workHours),
    });
    fireAndForget("notion:updateStaffSchedule", () =>
      notion.pages.update({
        page_id: staffId,
        properties: {
          근무시간표: { rich_text: [{ text: { content: serializeWorkHours(workHours) } }] },
          근무요일: { multi_select: Object.keys(workHours).map((d) => ({ name: d })) },
        } as any,
      })
    );
    return;
  }
  const updated = await notion.pages.update({
    page_id: staffId,
    properties: {
      근무시간표: { rich_text: [{ text: { content: serializeWorkHours(workHours) } }] },
      근무요일: { multi_select: Object.keys(workHours).map((d) => ({ name: d })) },
    } as any,
  });
  await dualWriteEntity("STAFF", updated);
}

// PostgreSQL(staff.pin_hash) 전용 — Notion 평문 PIN 폴백은 제거됐다
// (원장 확인: 재직 직원 중 pin_hash 누락 0명, 2026-09-20, staff.md
// PART 24). 여기서 실패하면 그대로 로그인 실패다 — Notion으로 다시
// 시도하지 않는다.
export async function findStaffByNameAndPin(name: string, pin: string) {
  const row = await pgFindByExactColumn("STAFF", "name", name);
  if (!row || row.resigned || !row.pin_hash) return null;
  const ok = await verifyPin(pin, row.pin_hash as string);
  if (!ok) return null;
  return {
    // notion_id가 아직 없는(postgres-primary로 막 만든 직원, 미러 대기
    // 중) 계정도 로그인 직후 session.staffId가 null이 되면 안 된다 —
    // PART 10/16/17/18과 동일한 종류의 버그, 여기서도 수정.
    id: (row.notion_id as string | null) ?? (row.id as string),
    name: row.name as string,
    role: row.role as string,
    mustChangePin: !!row.must_change_password,
  };
}

// 원장 직원 계정 관리 — 로그인 ID는 이름(로그인이 이름+PIN, 이름 중복은 생성 시 차단).
// 퇴사자(비활성)까지 포함하고, pin_hash 등 인증 정보는 절대 돌려주지 않는다.
export type StaffAccount = { id: string; name: string; role: string | null; loginId: string; active: boolean; mustChangePin: boolean; lastStatusChange: StaffStatusChange | null };
function lastStatusChange(sourcePayload: unknown): StaffStatusChange | null {
  const history = (sourcePayload as { statusHistory?: StaffStatusChange[] } | null)?.statusHistory;
  return Array.isArray(history) && history.length > 0 ? history[history.length - 1] : null;
}
export async function listStaffAccounts(): Promise<StaffAccount[]> {
  if (getDbProvider() !== "postgres") return [];
  const rows = await pgQueryRaw("STAFF", "id=not.is.null");
  return rows
    .map((r) => ({
      id: (r.notion_id as string | null) ?? (r.id as string),
      name: String(r.name ?? ""),
      role: (r.role as string | null) ?? null,
      loginId: String(r.name ?? ""),
      active: !r.resigned,
      mustChangePin: !!r.must_change_password,
      lastStatusChange: lastStatusChange(r.source_payload),
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, "ko"));
}

// 현재 지점(branch)의 직원인지 — 다른 지점 id면 null(변경 대상 아님).
export async function getStaffInBranch(staffId: string): Promise<{ id: string; name: string; role: string | null; active: boolean } | null> {
  if (getDbProvider() !== "postgres") return null;
  const row = await pgGetByNotionId("STAFF", staffId);
  if (!row) return null;
  return { id: (row.notion_id as string | null) ?? (row.id as string), name: String(row.name ?? ""), role: (row.role as string | null) ?? null, active: !row.resigned };
}

// 원장의 비밀번호(PIN) 재설정 — 기존 hashPin(scrypt) 그대로, 평문은 저장·로그·응답·Notion
// 어디에도 남기지 않는다. 재설정 후 첫 로그인에서 본인이 새 PIN으로 바꾸게 한다.
export async function resetStaffPin(staffId: string, newPin: string): Promise<void> {
  if (getDbProvider() !== "postgres") throw new Error("비밀번호 재설정은 Postgres 모드에서만 지원합니다.");
  // 원장 재설정은 분실·유출 대응이므로 그 직원의 기존 세션도 끊는다(새 비밀번호로 다시 로그인).
  await pgPatchByNotionId("STAFF", staffId, {
    pin_hash: await hashPin(newPin),
    must_change_password: true,
    source_payload: await staffSessionCutoffPayload(staffId),
  });
  revalidateTag(STAFF_CACHE_TAG);
  fireAndForget("notion:resetStaffPin", () =>
    notion.pages.update({ page_id: staffId, properties: { 비번변경필요: { checkbox: true } } as any })
  );
}

// 퇴사 처리 — Notion 페이지를 지우거나 보관(archive)하지 않고 "퇴사" 체크박스만
// 켠다. 페이지를 지우면 그 직원이 relation으로 연결된 과거 기록(클리닉 등)에서
// 조교 이름이 더 이상 뜨지 않게 되므로(관계가 가리키는 페이지 자체가 없어짐),
// 작성한 기록을 그대로 유지하려면 페이지는 살려두고 로그인/목록에서만 걸러야 한다.
// 이 시각 이전에 발급된 세션 쿠키를 무효화(lib/sessionGuard.ts). 새 컬럼 없이
// staff.source_payload.auth.sessionsValidAfter에 병합 저장한다.
async function staffSessionCutoffPayload(staffId: string, statusEntry?: StaffStatusChange): Promise<Record<string, unknown>> {
  const row = await pgGetByNotionId("STAFF", staffId);
  const payload = ((row?.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const auth = ((payload.auth as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...payload, auth: { ...auth, sessionsValidAfter: Date.now() } };
  if (statusEntry) {
    const history = Array.isArray(payload.statusHistory) ? (payload.statusHistory as StaffStatusChange[]) : [];
    merged.statusHistory = [...history, statusEntry];
  }
  return merged;
}

// 메모리(단어 앱) 학생 연결 — students.source_payload.memory.studentId (새 컬럼 없음). postgres 운영에서만 저장한다.
export async function getStudentMemoryLinks(studentIds: string[]): Promise<Record<string, string | null>> {
  if (getDbProvider() !== "postgres") return Object.fromEntries(studentIds.map((id) => [id, null]));
  const rows = await Promise.all(studentIds.map((id) => pgGetByNotionId("STUDENT", id)));
  return Object.fromEntries(
    studentIds.map((id, i) => {
      const memory = ((rows[i]?.source_payload as Record<string, unknown> | null)?.memory ?? null) as { studentId?: unknown } | null;
      return [id, typeof memory?.studentId === "string" ? memory.studentId : null];
    })
  );
}

export async function setStudentMemoryLink(studentId: string, memoryStudentId: string | null): Promise<boolean> {
  if (getDbProvider() !== "postgres") return false;
  const row = await pgGetByNotionId("STUDENT", studentId);
  if (!row) return false;
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const memory = memoryStudentId ? { studentId: memoryStudentId, linkedAt: new Date().toISOString() } : undefined;
  await pgPatchByNotionId("STUDENT", studentId, { source_payload: { ...payload, memory } });
  return true;
}

// 통합 로그인(academy-sso) — IdP 사용자 id(sub)를 staff.source_payload.auth.ssoSubject에 기록한다(새 컬럼 없음).
// back-channel logout 토큰에는 IdP sub만 오므로, 이 기록으로 어느 직원의 세션을 끊을지 찾는다.
export async function recordStaffSsoSubject(staffId: string, subject: string): Promise<void> {
  const row = await pgGetByNotionId("STAFF", staffId);
  if (!row) return;
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const auth = ((payload.auth as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  if (auth.ssoSubject === subject) return;
  await pgPatchByNotionId("STAFF", staffId, { source_payload: { ...payload, auth: { ...auth, ssoSubject: subject } } });
}

export async function findStaffIdBySsoSubject(subject: string): Promise<string | null> {
  if (getDbProvider() !== "postgres" || !/^[0-9a-f-]{36}$/i.test(subject)) return null;
  const rows = await pgQueryRaw("STAFF", `source_payload->auth->>ssoSubject=eq.${encodeURIComponent(subject)}`);
  const row = rows[0];
  return row ? ((row.notion_id as string | null) ?? (row.id as string)) : null;
}

// 그 직원의 모든 세션(통합 로그인·PIN 로그인 모두)을 지금 끊는다 — 비활성화·비밀번호 재설정과 같은 방식.
export async function endStaffSessions(staffId: string): Promise<void> {
  await pgPatchByNotionId("STAFF", staffId, { source_payload: await staffSessionCutoffPayload(staffId) });
  revalidateTag(STAFF_CACHE_TAG);
}

// 계정 활성/비활성 변경 이력 — staff.source_payload.statusHistory에 쌓는다(새 컬럼 없음).
export type StaffStatusChange = { active: boolean; at: string; byId: string | null; byName: string | null; reason: string };
export type StaffActor = { id: string | null; name: string | null };

// 비활성화는 계정 상태만 바꾼다 — 반 담당조교 relation, 업무 담당자, 클리닉 기록 등
// 기존 데이터는 그대로 두고, 현재 운영 조회(listClasses/listStaff/routeTask)에서
// 비활성 직원을 걸러 "재배정 필요"로 보이게 한다. 재활성화 때는 그 직원에게 아직
// 남아 있는 반 배정을 이력(source_payload.assistantHistory)으로 옮겨 끝낸다 —
// 재활성화만으로 옛 반 배정이 자동으로 되살아나면 안 되기 때문.
export async function setStaffResigned(staffId: string, resigned: boolean, actor: StaffActor = { id: null, name: null }, reason = "") {
  revalidateTag(STAFF_CACHE_TAG);
  const entry: StaffStatusChange = { active: !resigned, at: new Date().toISOString(), byId: actor.id, byName: actor.name, reason };
  if (getDbProvider() === "postgres") {
    // 비활성화는 기존 세션을 즉시 끊고, 재활성화도 옛 세션을 되살리지 않는다(새로 로그인).
    await pgPatchByNotionId("STAFF", staffId, { resigned, source_payload: await staffSessionCutoffPayload(staffId, entry) });
    fireAndForget("notion:setStaffResigned", () =>
      notion.pages.update({ page_id: staffId, properties: { 퇴사: { checkbox: resigned } } as any })
    );
  } else {
    const updated = await notion.pages.update({
      page_id: staffId,
      properties: { 퇴사: { checkbox: resigned } } as any,
    });
    await dualWriteEntity("STAFF", updated);
  }
  if (!resigned) await endStaffClassAssignments(staffId, "ended_before_reactivation", actor);
}

// 이 직원이 아직 들고 있는 반 담당조교 배정을 끝낸다(현재 배정에서 빼고 이력에 남김).
async function endStaffClassAssignments(staffId: string, reason: ClassAssistantEndReason, actor: StaffActor) {
  const classes = await listClassesRaw();
  for (const c of classes) {
    if (!c.assistantIds.includes(staffId)) continue;
    await assignClassAssistants(c.id, c.assistantIds.filter((id) => id !== staffId), actor, reason);
  }
}

export async function updateStaffPin(staffId: string, newPin: string) {
  if (getDbProvider() === "postgres") {
    // 로그인은 Postgres pin_hash만 검증(82e70b3) — 해시만 저장하고, 평문 PIN은 어디에도 쓰지 않는다.
    await pgPatchByNotionId("STAFF", staffId, { pin_hash: await hashPin(newPin), must_change_password: false });
    revalidateTag(STAFF_CACHE_TAG);
    fireAndForget("notion:updateStaffPin", () =>
      notion.pages.update({ page_id: staffId, properties: { 비번변경필요: { checkbox: false } } as any })
    );
    return;
  }
  const updated = await notion.pages.update({
    page_id: staffId,
    properties: {
      PIN: { rich_text: [{ text: { content: newPin } }] },
      비번변경필요: { checkbox: false },
    } as any,
  });
  // PIN 변경 직후에도 캐시가 옛 PIN을 들고 있으면 안 되므로 즉시 무효화.
  revalidateTag(STAFF_CACHE_TAG);
  // dual-write에서도 PIN은 STAFF T() 매핑에 없으니(payload에도 STAFF는 PIN 제외)
  // 안전하다 — 그대로 재사용.
  await dualWriteEntity("STAFF", updated);
  // pin_hash는 T() 매핑 밖이라 위 dualWriteEntity가 건드리지 않는다 — 여기서
  // 직접 채워야 Postgres 로그인 경로가 이번에 바뀐 새 PIN을 즉시 알 수 있다.
  if (branchCode()) {
    fireAndForget("pin-hash:update", async () => {
      const hash = await hashPin(newPin);
      await pgPatchByNotionId("STAFF", staffId, { pin_hash: hash });
    });
  }
}

// 강사/조교 계정 등록. 이름 중복(동명이인 오인/중복 로그인 계정 방지)을
// 막기 위해 캐시가 아니라 매번 최신 명단을 직접 조회해서 확인한다. 최초
// 비밀번호는 그대로 PIN에 저장하고 "비번변경필요"를 켜서, 등록된 직원이
// 처음 로그인할 때 반드시 자기 비밀번호로 바꾸도록 유도한다.
export async function createStaff(name: string, role: "강사" | "조교" | "행정", pin: string): Promise<string> {
  if (getDbProvider() === "postgres") {
    const dup = await pgFindByExactColumn("STAFF", "name", name);
    if (dup) throw new Error(`이미 "${name}" 이름의 계정이 있습니다.`);
    const row = await pgInsertRow("STAFF", {
      name,
      role,
      must_change_password: true,
      resigned: false,
      work_schedule: null,
      work_days: [],
    });
    // pin_hash는 여기서 바로 채운다 — 방금 입력받은 평문이므로 추측이 아니고,
    // Notion 미러(아래 fireAndForget)가 늦거나 실패해도 로그인이 즉시 된다.
    const hash = await hashPin(pin);
    try {
      await pgPatchById("STAFF", row.id, { pin_hash: hash });
    } catch (err) {
      // 이 시점에 실패하면 postgres에는 이미 STAFF 행이 생겼는데 pin_hash가
      // 없어 로그인이 안 되는 상태로 남는다 — 다음 실사용 시 원인 추적이
      // 가능하도록 어떤 행인지 남기고 그대로 던진다(호출부가 실패로 처리).
      console.error("[postgres-primary] createStaff: pin_hash patch failed, row left without pin_hash", {
        id: row.id,
        name,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    console.log("[postgres-primary] createStaff: postgres write ok", { id: row.id, name, role });
    revalidateTag(STAFF_CACHE_TAG);
    fireAndForget("notion:createStaff", async () => {
      const created = await notion.pages.create({
        parent: { data_source_id: DB.STAFF } as any,
        properties: {
          이름: { title: [{ text: { content: name } }] },
          역할: { select: { name: role } },
          // 평문 PIN은 Notion에 적지 않는다 — 로그인은 Postgres staff.pin_hash로만 검증한다.
          비번변경필요: { checkbox: true },
        } as any,
      });
      await pgSetNotionId("STAFF", row.id, created.id);
      console.log("[postgres-primary] createStaff: notion mirror synced", { id: row.id, notionId: created.id });
    });
    // 반환값은 postgres 고유 id일 수 있다(Notion 미러가 아직 안 끝난 경우) —
    // lib/supabasePgRead.ts의 displayId() 폴백 덕분에 목록/상세 조회, 이후
    // pgPatchByNotionId 등 relation 참조 모두 이 id로 정상 동작한다.
    return row.id;
  }

  const res: any = await notion.dataSources.query({ data_source_id: DB.STAFF, page_size: 100 });
  const dup = res.results.find((p: any) => getTitle(p, "이름") === name);
  if (dup) throw new Error(`이미 "${name}" 이름의 계정이 있습니다.`);

  const created = await notion.pages.create({
    parent: { data_source_id: DB.STAFF } as any,
    properties: {
      이름: { title: [{ text: { content: name } }] },
      역할: { select: { name: role } },
      PIN: { rich_text: [{ text: { content: pin } }] },
      비번변경필요: { checkbox: true },
    } as any,
  });
  revalidateTag(STAFF_CACHE_TAG);
  await dualWriteEntity("STAFF", created);
  if (branchCode()) {
    fireAndForget("pin-hash:create", async () => {
      const hash = await hashPin(pin);
      await pgPatchByNotionId("STAFF", created.id, { pin_hash: hash });
    });
  }
  return created.id;
}

async function listClassesRaw() {
  if (getDbProvider() === "postgres") {
    const rows = await pgListClassesRaw();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      teachers: splitTeachers(r.teachersRaw),
      dayTeachers: parseDayTeachers(r.dayTeachersRaw),
      days: r.days,
      time: r.time,
      level: r.level,
      type: r.type,
      studentIds: r.studentIds,
      assistantIds: r.assistantIds,
      assistantHistory: r.assistantHistory as ClassAssistantHistoryEntry[],
    }));
  }
  const results = await queryAllPages({ data_source_id: DB.CLASS });
  return results.map((p: any) => ({
    id: p.id,
    name: getTitle(p, "반이름"),
    teachers: splitTeachers(getRichText(p, "담당교사")),
    dayTeachers: parseDayTeachers(getRichText(p, "요일별담당교사")),
    days: getMultiSelect(p, "요일"),
    time: getRichText(p, "시간"),
    level: getSelect(p, "레벨"),
    // 시험기간에 학교/학년별로 임시 편성하는 시험대비반 구분 — 기존 반은
    // 값이 없으므로 "정규"로 취급한다. 학생의 소속반은 원래 복수 선택
    // 가능해서 시험대비반에 추가해도 원래 반 소속은 그대로 유지된다.
    type: (getSelect(p, "구분") as string | null) ?? "정규",
    studentIds: getRelationIds(p, "소속학생"),
    assistantIds: getRelationIds(p, "담당조교"),
    assistantHistory: [] as ClassAssistantHistoryEntry[],
  }));
}

// 현재 운영용 반 목록 — assistantIds에는 재직(활성) 직원만 담는다. 비활성 직원은
// DB relation에는 남아 있어도(과거 담당 관계 보존) 현재 담당자가 아니므로
// inactiveAssistantIds로 따로 주고, 재직 담당자가 아무도 없으면 needsReassign.
// 담당 조교를 쓰는 모든 곳(배정 화면, 조교 "내 담당반", 업무 자동배정)이 이걸 거친다.
// 담당교사(이름 텍스트)·요일별 교시 담당교사도 퇴사한 직원 이름은 빼서 "미배정"으로 보여 준다.
// 직원 목록에 없는 이름(외부 강사 등)은 건드리지 않는다 — 퇴사로 표시된 이름만 뺀다.
export async function listClasses() {
  const [classes, active, accounts] = await Promise.all([listClassesRaw(), listStaff(), listStaffAccounts().catch(() => [])]);
  const activeIds = new Set(active.map((s) => s.id));
  const activeNames = new Set(active.map((s) => s.name.trim()));
  const resignedNames = new Set(accounts.filter((a) => !a.active && !activeNames.has(a.name.trim())).map((a) => a.name.trim()));
  const isResigned = (name: string) => resignedNames.has(name.trim());
  return classes.map(({ assistantHistory: _history, ...c }) => {
    const assistantIds = c.assistantIds.filter((id) => activeIds.has(id));
    const inactiveAssistantIds = c.assistantIds.filter((id) => !activeIds.has(id));
    const teachers = c.teachers.filter((t) => !isResigned(t));
    const dayTeachers: DayTeachers = {};
    for (const [day, periods] of Object.entries(c.dayTeachers)) {
      const kept = Object.fromEntries(Object.entries(periods).filter(([, t]) => !isResigned(t)));
      if (Object.keys(kept).length > 0) dayTeachers[day] = kept;
    }
    return { ...c, teachers, dayTeachers, assistantIds, inactiveAssistantIds, needsReassign: assistantIds.length === 0 && inactiveAssistantIds.length > 0 };
  });
}

// 반 담당조교 배정이 끝난 이력 — classes.source_payload.assistantHistory(새 컬럼 없음).
// 현재 배정(assistant_notion_ids)에서 빠지는 순간 여기 남겨, 과거 담당 관계를 지우지 않는다.
export type ClassAssistantEndReason = "manual_change" | "ended_before_reactivation";
export type ClassAssistantHistoryEntry = { staffId: string; endedAt: string; endedById: string | null; endedByName: string | null; reason: ClassAssistantEndReason };

// 반 단위로 조교를 배정 — 개별 학생을 매번 검색해서 고르는 대신, 원장/행정이
// "이 조교는 이 반을 담당한다"를 미리 설정해두면 조교 쪽에서 그 반 명단을
// 한 번에 불러올 수 있다.
export async function assignClassAssistants(
  classId: string,
  assistantIds: string[],
  actor: StaffActor = { id: null, name: null },
  reason: ClassAssistantEndReason = "manual_change"
) {
  if (getDbProvider() === "postgres") {
    // pgGetByNotionId/pgPatchByNotionId는 이 배포 지점(branch_id)으로만 찾는다 — 다른 지점 반이면 없음.
    const row = await pgGetByNotionId("CLASS", classId);
    if (!row) return false;
    const prev = ((row?.assistant_notion_ids as string[] | null) ?? []);
    const payload = ((row?.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
    const endedAt = new Date().toISOString();
    const ended: ClassAssistantHistoryEntry[] = prev
      .filter((id) => !assistantIds.includes(id))
      .map((staffId) => ({ staffId, endedAt, endedById: actor.id, endedByName: actor.name, reason }));
    const patch: Record<string, unknown> = { assistant_notion_ids: assistantIds };
    if (ended.length > 0) {
      const history = Array.isArray(payload.assistantHistory) ? (payload.assistantHistory as ClassAssistantHistoryEntry[]) : [];
      patch.source_payload = { ...payload, assistantHistory: [...history, ...ended] };
    }
    await pgPatchByNotionId("CLASS", classId, patch);
    fireAndForget("notion:assignClassAssistants", () =>
      notion.pages.update({ page_id: classId, properties: { 담당조교: { relation: assistantIds.map((id) => ({ id })) } } as any })
    );
    return true;
  }
  const updated = await notion.pages.update({
    page_id: classId,
    properties: { 담당조교: { relation: assistantIds.map((id) => ({ id })) } } as any,
  });
  await dualWriteEntity("CLASS", updated);
  return true;
}

export async function createClass(input: {
  name: string;
  teachers?: string[];
  dayTeachers?: DayTeachers;
  days?: string[];
  time?: string;
  level?: string;
  type?: string;
}): Promise<string> {
  const category = input.type === "시험대비" ? "시험대비" : "정규";

  if (getDbProvider() === "postgres") {
    const row = await pgInsertRow("CLASS", {
      name: input.name,
      teachers: input.teachers && input.teachers.length > 0 ? joinTeachers(input.teachers) : null,
      day_teachers: input.dayTeachers && Object.keys(input.dayTeachers).length > 0 ? serializeDayTeachers(input.dayTeachers) : null,
      days: input.days ?? [],
      time_text: input.time ?? null,
      level: input.level ?? null,
      category,
      student_notion_ids: [],
      assistant_notion_ids: [],
    });
    console.log("[postgres-primary] createClass: postgres write ok", { id: row.id, name: input.name });
    fireAndForget("notion:createClass", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.CLASS } as any,
        properties: {
          반이름: { title: [{ text: { content: input.name } }] },
          ...(input.teachers && input.teachers.length > 0
            ? { 담당교사: { rich_text: [{ text: { content: joinTeachers(input.teachers) } }] } }
            : {}),
          ...(input.dayTeachers && Object.keys(input.dayTeachers).length > 0
            ? { 요일별담당교사: { rich_text: [{ text: { content: serializeDayTeachers(input.dayTeachers) } }] } }
            : {}),
          ...(input.days && input.days.length > 0 ? { 요일: { multi_select: input.days.map((d) => ({ name: d })) } } : {}),
          ...(input.time ? { 시간: { rich_text: [{ text: { content: input.time } }] } } : {}),
          ...(input.level ? { 레벨: { select: { name: input.level } } } : {}),
          구분: { select: { name: category } },
        } as any,
      });
      await pgSetNotionId("CLASS", row.id, page.id);
      console.log("[postgres-primary] createClass: notion mirror synced", { id: row.id, notionId: page.id });
    });
    return row.id;
  }

  const page = await notion.pages.create({
    parent: { data_source_id: DB.CLASS } as any,
    properties: {
      반이름: { title: [{ text: { content: input.name } }] },
      ...(input.teachers && input.teachers.length > 0
        ? { 담당교사: { rich_text: [{ text: { content: joinTeachers(input.teachers) } }] } }
        : {}),
      ...(input.dayTeachers && Object.keys(input.dayTeachers).length > 0
        ? { 요일별담당교사: { rich_text: [{ text: { content: serializeDayTeachers(input.dayTeachers) } }] } }
        : {}),
      ...(input.days && input.days.length > 0 ? { 요일: { multi_select: input.days.map((d) => ({ name: d })) } } : {}),
      ...(input.time ? { 시간: { rich_text: [{ text: { content: input.time } }] } } : {}),
      ...(input.level ? { 레벨: { select: { name: input.level } } } : {}),
      구분: { select: { name: category } },
    } as any,
  });
  await dualWriteEntity("CLASS", page);
  return page.id;
}

// 반명 변경을 포함한 반 정보 수정 — 반이름(title) 수정은 기존에 이 반을
// 참조하는 다른 레코드들(학생 소속반 relation 등)에 영향을 주지 않는다.
// Notion relation은 페이지 id로 연결되므로 제목만 바뀌어도 관계는 그대로 유지됨.
export async function updateClass(
  classId: string,
  input: {
    name?: string;
    teachers?: string[];
    dayTeachers?: DayTeachers;
    days?: string[];
    time?: string;
    level?: string;
    type?: string;
  }
) {
  function buildProperties() {
    const properties: any = {};
    if (input.name) properties["반이름"] = { title: [{ text: { content: input.name } }] };
    if (input.teachers !== undefined)
      properties["담당교사"] = { rich_text: [{ text: { content: joinTeachers(input.teachers) } }] };
    if (input.dayTeachers !== undefined)
      properties["요일별담당교사"] = { rich_text: [{ text: { content: serializeDayTeachers(input.dayTeachers) } }] };
    if (input.days !== undefined) properties["요일"] = { multi_select: input.days.map((d) => ({ name: d })) };
    if (input.time !== undefined) properties["시간"] = { rich_text: [{ text: { content: input.time } }] };
    if (input.level !== undefined) properties["레벨"] = input.level ? { select: { name: input.level } } : { select: null };
    if (input.type !== undefined) properties["구분"] = { select: { name: input.type === "시험대비" ? "시험대비" : "정규" } };
    return properties;
  }

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.name) patch.name = input.name;
    if (input.teachers !== undefined) patch.teachers = joinTeachers(input.teachers);
    if (input.dayTeachers !== undefined) patch.day_teachers = serializeDayTeachers(input.dayTeachers);
    if (input.days !== undefined) patch.days = input.days;
    if (input.time !== undefined) patch.time_text = input.time;
    if (input.level !== undefined) patch.level = input.level || null;
    if (input.type !== undefined) patch.category = input.type === "시험대비" ? "시험대비" : "정규";
    await pgPatchByNotionId("CLASS", classId, patch);
    fireAndForget("notion:updateClass", () => notion.pages.update({ page_id: classId, properties: buildProperties() }));
    return;
  }
  const updated = await notion.pages.update({ page_id: classId, properties: buildProperties() });
  await dualWriteEntity("CLASS", updated);
}

// 반 삭제(보관 처리) — 학생이 한 명도 등록되지 않은 반을 정리할 때 쓴다.
// 소속학생/진도기록 등이 이미 있는 반을 실수로 지우는 걸 막기 위해 호출
// 전에 studentIds가 비어있는지 라우트에서 확인한다.
export async function deleteClass(classId: string) {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("CLASS", classId);
    fireAndForget("notion:deleteClass", () => notion.pages.update({ page_id: classId, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: classId, archived: true });
  await dualWriteEntity("CLASS", archived);
}

// 반이름 중복 생성/개명을 막을 때 쓴다 — "(숫자)" seed-data 접미사를 떼고
// 비교해 "파닉스"와 "파닉스 (2)"도 같은 이름으로 취급한다. excludeId를 주면
// (수정 중인 반 자기 자신) 비교에서 제외한다.
export async function findClassByName(name: string, excludeId?: string) {
  const trimmed = stripClassSuffix(name).trim();
  const classes = await listClasses();
  return classes.find((c) => c.id !== excludeId && stripClassSuffix(c.name).trim() === trimmed) ?? null;
}

// Used when a staff member types a class name directly instead of picking
// from the dropdown (e.g. a brand-new class not yet set up in DB①). Matches
// an existing class by exact name first (ignoring the "(숫자)" seed-data
// suffix some class names carry); creates a minimal DB① record only if
// nothing matches.
export async function resolveOrCreateClass(name: string): Promise<string> {
  const trimmed = name.trim();
  const classes = await listClasses();
  const exact = classes.find((c) => c.name === trimmed || stripClassSuffix(c.name) === trimmed);
  if (exact) return exact.id;

  if (getDbProvider() === "postgres") {
    const row = await pgInsertRow("CLASS", { name: trimmed, days: [], student_notion_ids: [], assistant_notion_ids: [] });
    console.log("[postgres-primary] resolveOrCreateClass: postgres write ok", { id: row.id, name: trimmed });
    fireAndForget("notion:resolveOrCreateClass", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.CLASS } as any,
        properties: { 반이름: { title: [{ text: { content: trimmed } }] } } as any,
      });
      await pgSetNotionId("CLASS", row.id, page.id);
      console.log("[postgres-primary] resolveOrCreateClass: notion mirror synced", { id: row.id, notionId: page.id });
    });
    return row.id;
  }

  const page = await notion.pages.create({
    parent: { data_source_id: DB.CLASS } as any,
    properties: {
      반이름: { title: [{ text: { content: trimmed } }] },
    } as any,
  });
  // (기존에는 여기서 dualWriteEntity 호출이 빠져 있었다 — Notion-first 배포에서
  // resolveOrCreateClass로 만든 반이 Supabase 미러에 전혀 안 남는 결함이었다.)
  await dualWriteEntity("CLASS", page);
  return page.id;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Compares calendar-date strings (YYYY-MM-DD) as abstract Y/M/D via Date.UTC,
// never through the server's real local timezone — see lib/date.ts.
function isWithinDays(dateStr: string | null, days: number): boolean {
  if (!dateStr) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const [ty, tm, td] = todayKST().split("-").map(Number);
  const diff = Date.UTC(ty, tm - 1, td) - Date.UTC(y, m - 1, d);
  return diff >= 0 && diff <= days * DAY_MS;
}

function addDaysToDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Latest exam score per student ("직전 학교시험 점수"), built from one full
// scan of DB⑦ so we don't do a per-student round trip.
async function latestExamScoreMap(): Promise<
  Map<string, { date: string; score: number | null; subject: string | null; examName: string }>
> {
  const results = await queryAllPages({ data_source_id: DB.EXAM_SCORE });
  const map = new Map<string, { date: string; score: number | null; subject: string | null; examName: string }>();
  for (const p of results) {
    const ids = getRelationIds(p, "학생");
    const date = getDate(p, "날짜");
    if (ids.length === 0 || !date) continue;
    const studentId = ids[0];
    const existing = map.get(studentId);
    if (!existing || date > existing.date) {
      map.set(studentId, {
        date,
        score: getNumber(p, "점수"),
        subject: getSelect(p, "과목"),
        examName: getRichText(p, "시험명"),
      });
    }
  }
  return map;
}

async function classNameMap(): Promise<Map<string, string>> {
  const classes = await listClasses();
  return new Map(classes.map((c) => [c.id, stripClassSuffix(c.name)]));
}

function mapStudentPage(p: any, examMap: Map<string, any>, classNameById: Map<string, string>) {
  const enrolledAt = getDate(p, "등원일");
  const classIds = getRelationIds(p, "소속반");
  return {
    id: p.id,
    name: getTitle(p, "이름"),
    school: getRichText(p, "학교"),
    grade: getSelect(p, "학년"),
    status: getSelect(p, "상태"),
    phone: getPhone(p, "연락처"),
    parentPhone: getPhone(p, "학부모연락처"),
    classIds,
    classNames: classIds.map((id) => classNameById.get(id) ?? "알수없음"),
    attendanceRate: getRollupNumber(p, "누적출석률"),
    homeworkRate: getRollupNumber(p, "누적숙제제출률"),
    vocabPassRate: getRollupNumber(p, "누적단어테스트통과율"),
    registeredAt: getDate(p, "등록일"),
    enrolledAt,
    isNew: isWithinDays(enrolledAt, 30),
    tuitionDay: getNumber(p, "회비일"),
    learningLevel: getRichText(p, "학습레벨"),
    levelOverride: getNumber(p, "레벨Lv"),
    memo: getRichText(p, "메모"),
    action: getRichText(p, "조치"),
    actionOwner: getRichText(p, "조치담당자"),
    actionAlarmDate: getDate(p, "조치알람일"),
    latestExam: examMap.get(p.id) ?? null,
  };
}

export async function searchStudents(query: string, classId?: string, includeInactive = false) {
  if (getStudentReadProvider() === "postgres") {
    return pgSearchStudents(query, classId, includeInactive);
  }
  const [results, examMap, classById] = await Promise.all([
    queryAllPages({
      data_source_id: DB.STUDENT,
      filter: query ? { property: "이름", title: { contains: query } } : undefined,
    }),
    latestExamScoreMap(),
    classNameMap(),
  ]);
  let mapped = results.map((p: any) => mapStudentPage(p, examMap, classById));
  // 퇴원/휴원 학생은 검색/명단/피커 등 모든 노출 화면에서 제외한다. 학습
  // 기록(DB④일일기록·성적 등)은 학생 페이지 자체를 지우지 않는 한 그대로
  // 보존되므로 데이터 손실은 없다. 예외적으로 학생 정보수정 화면처럼
  // 상태를 되돌리기 위해 퇴원/휴원 학생 본인을 찾아야 하는 곳만
  // includeInactive=true로 이 필터를 건너뛴다.
  if (!includeInactive) mapped = mapped.filter((s) => s.status !== "퇴원" && s.status !== "휴원");
  if (classId) mapped = mapped.filter((s) => s.classIds.includes(classId));
  return mapped;
}

// 자연어 입력 roster는 이름/학교/학년/상태/반만 있으면 되는데, searchStudents("")는
// mapPgStudent를 거치며 daily_records/exam_scores 테이블 전체를 스캔해
// 출석률/최근성적까지 계산한다(화면 학생목록용 기능, 여기선 안 씀). 실측
// 결과(2026-09-19, staff.md PART 8) 이 두 전체조회가 roster 조회 2.7초 중
// 대부분을 차지해서, Postgres일 때는 그 두 집계를 아예 안 하는 가벼운
// 쿼리(pgListNlRosterStudents)로 대체한다. Notion 경로는 손대지 않는다
// (건드릴 계획 자체가 이미 없는 레거시 경로).
async function nlRosterStudents(): Promise<NlRosterStudent[]> {
  if (getStudentReadProvider() === "postgres") {
    return pgListNlRosterStudents();
  }
  const all = await searchStudents("");
  return all.map((s) => ({ id: s.id, name: s.name, school: s.school, grade: s.grade, status: s.status, classIds: s.classIds }));
}

// 자연어 입력(lib/nl-input.ts)의 여러 경로가 매 요청마다 각각 전교생/반/직원
// 목록을 따로 불러오면서 같은 목록을 두 번 조회하는 경우가 있었다 — 실제로
// Notion 429(rate_limited)가 프로덕션에서 관측되어(운영 로그 확인), 20초
// 캐시로 완화한다. listStaff는 이미 자체 캐시가 있으니 그대로 감싸기만
// 해도 된다.
const NL_ROSTER_CACHE_TAG = "nl-roster";
const getCachedNlRoster = unstable_cache(
  async () => {
    mark("nlRoster:cache_miss:before_fetch");
    const [students, classes, staff] = await Promise.all([nlRosterStudents(), listClasses(), listStaff()]);
    mark("nlRoster:cache_miss:after_fetch");
    return { students, classes, staff };
  },
  ["nl-roster"],
  { revalidate: 20, tags: [NL_ROSTER_CACHE_TAG] }
);
export async function getNlRoster(): Promise<{
  students: NlRosterStudent[];
  classes: Awaited<ReturnType<typeof listClasses>>;
  staff: Awaited<ReturnType<typeof listStaff>>;
}> {
  return getCachedNlRoster();
}

export async function getStudent(id: string) {
  if (getStudentReadProvider() === "postgres") {
    const row = await pgGetStudent(id);
    if (row) return row;
    // Postgres에 아직 없는 id(예: 방금 Notion에서만 생성돼 미러가 안 끝난
    // 경우)면 Notion으로 폴백해 빈 화면을 보여주지 않는다.
  }
  const [p, examMap, classById]: [any, Map<string, any>, Map<string, string>] = await Promise.all([
    notion.pages.retrieve({ page_id: id }),
    latestExamScoreMap(),
    classNameMap(),
  ]);
  return mapStudentPage(p, examMap, classById);
}

export async function getStudentDailyRecords(studentId: string) {
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("DAILY_RECORD", `student_notion_ids=cs.{${encodeURIComponent(studentId)}}`);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((a.record_date as string) ?? "").localeCompare((b.record_date as string) ?? ""))
      .slice(0, 100)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.record_date as string | null) ?? null,
        attendance: (r.attendance as string | null) ?? null,
        homeworkDone: !!r.homework_done,
        vocabResult: (r.vocab_result as string | null) ?? null,
        achievement: (r.achievement as string) ?? "",
        progress: (r.progress_content as string) ?? "",
      }));
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.DAILY_RECORD,
    filter: {
      property: "학생",
      relation: { contains: studentId },
    },
    sorts: [{ property: "날짜", direction: "ascending" }],
    page_size: 100,
  });
  return res.results.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    attendance: getSelect(p, "출결"),
    homeworkDone: getCheckbox(p, "과제여부"),
    vocabResult: getSelect(p, "단어테스트결과"),
    achievement: getRichText(p, "성취사항"),
    progress: getRichText(p, "진도내용"),
  }));
}

// Full cumulative record for one student — 진도/과제 text (joined from the
// class-level DB③ progress page each daily record points back to), 보강
// history, and 상담 history — for the "전체기록 보기" print-friendly popup.
export async function getStudentFullHistory(studentId: string) {
  if (getDbProvider() === "postgres") {
    const encStudent = encodeURIComponent(studentId);
    const [dailyRows, makeupRows, actionRows, reviewRows, clinicTaskRows, counselingRows, inboxRows, clinicRows, slackRows, staffMap, examPrepSheet] =
      await Promise.all([
        pgQueryRaw("DAILY_RECORD", `student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("TODO", `type=eq.${encodeURIComponent("보강")}&student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("TODO", `type=eq.${encodeURIComponent("조치사항")}&student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("TODO", `type=eq.${encodeURIComponent("복습")}&student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("TODO", `type=eq.${encodeURIComponent("클리닉")}&student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("COUNSELING", `student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("ADMIN_INBOX", `student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("CLINIC", `student_notion_ids=cs.{${encStudent}}`),
        pgQueryRaw("SLACK_RECORDS", `student_notion_ids=cs.{${encStudent}}`),
        pgStaffNameMap(),
        getExamPrepSheet(studentId),
      ]);

    const dailyFiltered = dailyRows
      .filter(pgNotArchived)
      .sort((a, b) => ((a.record_date as string) ?? "").localeCompare((b.record_date as string) ?? ""));
    const progressPageIds = Array.from(
      new Set(dailyFiltered.map((r) => (r.class_progress_notion_ids as string[] | undefined)?.[0]).filter((v): v is string => !!v))
    );
    const progressRows =
      progressPageIds.length > 0
        ? await pgQueryRaw(
            "CLASS_PROGRESS",
            `or=(${progressPageIds.map((id) => `notion_id.eq.${encodeURIComponent(id)},id.eq.${encodeURIComponent(id)}`).join(",")})`
          )
        : [];
    const homeworkByProgressId = new Map<string, string>();
    for (const pr of progressRows) {
      const homework = (pr.homework_content as string) ?? "";
      if (pr.notion_id) homeworkByProgressId.set(pr.notion_id as string, homework);
      if (pr.id) homeworkByProgressId.set(pr.id as string, homework);
    }

    const progress = dailyFiltered.map((r) => {
      const progressPageId = (r.class_progress_notion_ids as string[] | undefined)?.[0] ?? null;
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.record_date as string | null) ?? null,
        progress: (r.progress_content as string) ?? "",
        homework: progressPageId ? homeworkByProgressId.get(progressPageId) ?? "" : "",
        attendance: (r.attendance as string | null) ?? null,
        homeworkDone: !!r.homework_done,
      };
    });

    const makeup = makeupRows
      .filter(pgNotArchived)
      .map((r) => {
        const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.due_date as string | null) ?? null,
          time: (r.time_text as string) ?? "",
          owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
          done: !!r.complete,
        };
      })
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const actions = actionRows
      .filter(pgNotArchived)
      .map((r) => {
        const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.due_date as string | null) ?? null,
          content: (r.title as string) ?? "",
          owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
        };
      })
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const counseling = counselingRows
      .filter(pgNotArchived)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.record_date as string | null) ?? null,
        counselor: (r.counselor as string) ?? "",
        content: (r.content as string) ?? "",
        followUp: (r.follow_up as string) ?? "",
        enteredBy: (r.entered_by as string) ?? "",
      }))
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const inquiries = inboxRows
      .filter(pgNotArchived)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.start_date as string | null) ?? null,
        type: (r.input_type as string | null) ?? null,
        content: (r.content as string) ?? "",
        done: !!r.complete,
        enteredBy: (r.entered_by as string) ?? "",
      }))
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const slack = slackRows
      .filter(pgNotArchived)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.written_at as string | null) ?? null,
        content: (r.original as string) ?? "",
        author: (r.author as string) ?? "",
        permalink: (r.permalink as string) ?? "",
        status: (r.status as string | null) ?? null,
        linkStatus: (r.link_status as string | null) ?? null,
      }))
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const clinicFromRecords = clinicRows.filter(pgNotArchived).map((r) => {
      const assistantId = (r.assistant_notion_ids as string[] | undefined)?.[0];
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.record_date as string | null) ?? null,
        assistant: assistantId ? staffMap.get(assistantId) ?? "-" : "-",
        content: (r.content as string) ?? "",
        nextPrep: (r.next_preparation as string) ?? "",
        source: "record" as const,
      };
    });
    const clinicFromTasks = clinicTaskRows.filter(pgNotArchived).map((r) => {
      const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.due_date as string | null) ?? null,
        assistant: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
        content: (r.memo as string) ?? "",
        nextPrep: "",
        source: "task" as const,
      };
    });
    const clinic = [...clinicFromRecords, ...clinicFromTasks].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const review = reviewRows
      .filter(pgNotArchived)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.due_date as string | null) ?? null,
        content: (r.memo as string) ?? "",
        done: !!r.complete,
      }))
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

    const textSourcesRaw =
      examPrepSheet.data.level === "고등" ? examPrepSheet.data.high.textSources : examPrepSheet.data.middle.textSources;
    const textSources = textSourcesRaw.map((t) => ({
      id: t.id,
      category: t.category,
      label: t.label,
      detail: t.detail,
      stepsDone: t.steps.filter((s) => s.done).length,
      stepsTotal: t.steps.length,
      vocabDone: t.vocab.filter((v) => v.done).length,
      vocabTotal: t.vocab.length,
    }));
    const examPrep = examPrepSheet.id
      ? {
          level: examPrepSheet.level,
          examTitle: examPrepSheet.examTitle,
          examRange: examPrepSheet.examRange,
          examDate: examPrepSheet.examDate,
          teachers: examPrepSheet.teachers,
          progress: examPrepSheet.progress,
          weakPoints: examPrepSheet.weakPoints,
          updatedAt: examPrepSheet.updatedAt,
          categories: computeCategoryBreakdown(examPrepSheet.data),
          textSources,
        }
      : null;

    return { progress, makeup, actions, counseling, inquiries, clinic, review, slack, examPrep };
  }

  const dailyRes = await notion.dataSources.query({
    data_source_id: DB.DAILY_RECORD,
    filter: { property: "학생", relation: { contains: studentId } },
    sorts: [{ property: "날짜", direction: "ascending" }],
    page_size: 100,
  });
  const dailyRecords = dailyRes.results.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    progress: getRichText(p, "진도내용"),
    attendance: getSelect(p, "출결"),
    homeworkDone: getCheckbox(p, "과제여부"),
    progressPageId: getRelationIds(p, "반별진도원본")[0] ?? null,
  }));

  const progressIds = Array.from(
    new Set(dailyRecords.map((r) => r.progressPageId).filter((id): id is string => !!id))
  );
  const progressPages = await Promise.all(
    progressIds.map((id) => notion.pages.retrieve({ page_id: id }))
  );
  const homeworkByProgressId = new Map(progressPages.map((p: any) => [p.id, getRichText(p, "과제내용")]));

  const progress = dailyRecords.map((r) => ({
    id: r.id,
    date: r.date,
    progress: r.progress,
    homework: r.progressPageId ? homeworkByProgressId.get(r.progressPageId) ?? "" : "",
    attendance: r.attendance,
    homeworkDone: r.homeworkDone,
  }));

  const [makeupTodos, actionTodos, reviewTodos, clinicTasks, counselingEntries, inboxEntries, clinicEntries, slackEntries, staffMap, examPrepSheet] = await Promise.all([
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "보강" } },
          { property: "관련학생", relation: { contains: studentId } },
        ],
      },
    }),
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "조치사항" } },
          { property: "관련학생", relation: { contains: studentId } },
        ],
      },
    }),
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "복습" } },
          { property: "관련학생", relation: { contains: studentId } },
        ],
      },
    }),
    // "조교 클리닉 지시"(AssignClinicTaskForm)로 만든 DB⑱할일관리의 유형="클리닉"
    // 항목 — 조교가 실제 클리닉 진행 내용을 여기 메모에 적는다. DB⑮조교클리닉기록
    // (AssistantClinicForm으로 만든 별도 기록)과는 다른 데이터라 지금까지 전체기록의
    // "클리닉 기록" 섹션에서 완전히 빠져 있었다 — 아래에서 함께 합쳐준다.
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "클리닉" } },
          { property: "관련학생", relation: { contains: studentId } },
        ],
      },
    }),
    queryAllPages({
      data_source_id: DB.COUNSELING,
      filter: { property: "학생", relation: { contains: studentId } },
    }),
    queryAllPages({
      data_source_id: DB.ADMIN_INBOX,
      filter: { property: "대상학생", relation: { contains: studentId } },
    }),
    queryAllPages({
      data_source_id: DB.CLINIC,
      filter: { property: "담당학생", relation: { contains: studentId } },
    }),
    DB.SLACK_RECORDS
      ? queryAllPages({
          data_source_id: DB.SLACK_RECORDS,
          filter: { property: "학생", relation: { contains: studentId } },
          sorts: [{ property: "작성시각", direction: "ascending" }],
        })
      : Promise.resolve([]),
    staffNameMap(),
    getExamPrepSheet(studentId),
  ]);

  const makeup = makeupTodos
    .map((p: any) => {
      const ownerId = getRelationIds(p, "담당자")[0];
      return {
        id: p.id,
        date: getDate(p, "예정일"),
        time: getRichText(p, "시간"),
        owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
        done: getCheckbox(p, "완료여부"),
      };
    })
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const actions = actionTodos
    .map((p: any) => {
      const ownerId = getRelationIds(p, "담당자")[0];
      return {
        id: p.id,
        date: getDate(p, "예정일"),
        content: getTitle(p, "제목"),
        owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
      };
    })
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const counseling = counselingEntries
    .map((p: any) => ({
      id: p.id,
      date: getDate(p, "날짜"),
      counselor: getRichText(p, "상담자"),
      content: getRichText(p, "상담내용"),
      followUp: getRichText(p, "후속조치"),
      enteredBy: getRichText(p, "입력자"),
    }))
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const inquiries = inboxEntries
    .map((p: any) => ({
      id: p.id,
      date: getDate(p, "날짜"),
      type: getSelect(p, "입력유형"),
      content: getRichText(p, "내용"),
      done: getCheckbox(p, "처리완료"),
      enteredBy: getRichText(p, "입력자"),
    }))
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const slack = slackEntries.map((p: any) => ({
    id: p.id,
    date: getDate(p, "작성시각"),
    content: getRichText(p, "원문"),
    author: getRichText(p, "Slack작성자"),
    permalink: getUrl(p, "원문링크") ?? "",
    status: getSelect(p, "상태"),
    linkStatus: getSelect(p, "연결상태"),
  }));

  const clinicFromRecords = clinicEntries.map((p: any) => {
    const assistantId = getRelationIds(p, "조교")[0];
    return {
      id: p.id,
      date: getDate(p, "날짜"),
      assistant: assistantId ? staffMap.get(assistantId) ?? "-" : "-",
      content: getRichText(p, "진행내용"),
      nextPrep: getRichText(p, "다음준비사항"),
      source: "record" as const,
    };
  });
  const clinicFromTasks = clinicTasks.map((p: any) => {
    const ownerId = getRelationIds(p, "담당자")[0];
    return {
      id: p.id,
      date: getDate(p, "예정일"),
      assistant: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
      content: getRichText(p, "메모"),
      nextPrep: "",
      source: "task" as const,
    };
  });
  const clinic = [...clinicFromRecords, ...clinicFromTasks].sort((a, b) =>
    (a.date ?? "").localeCompare(b.date ?? "")
  );

  const review = reviewTodos
    .map((p: any) => ({
      id: p.id,
      date: getDate(p, "예정일"),
      content: getRichText(p, "메모"),
      done: getCheckbox(p, "완료여부"),
    }))
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  // 고등은 텍스트(교과서/부교재/모의고사/학교프린트)별로, 중등은 과(Lesson)
  // 별로 워크북 9단계·단어암기를 따로 관리하므로, 전체기록에서도 카테고리
  // 합산 뿐 아니라 텍스트/과별 진행 상황을 바로 볼 수 있게 함께 내려준다.
  const textSourcesRaw =
    examPrepSheet.data.level === "고등" ? examPrepSheet.data.high.textSources : examPrepSheet.data.middle.textSources;
  const textSources = textSourcesRaw.map((t) => ({
    id: t.id,
    category: t.category,
    label: t.label,
    detail: t.detail,
    stepsDone: t.steps.filter((s) => s.done).length,
    stepsTotal: t.steps.length,
    vocabDone: t.vocab.filter((v) => v.done).length,
    vocabTotal: t.vocab.length,
  }));

  const examPrep = examPrepSheet.id
    ? {
        level: examPrepSheet.level,
        examTitle: examPrepSheet.examTitle,
        examRange: examPrepSheet.examRange,
        examDate: examPrepSheet.examDate,
        teachers: examPrepSheet.teachers,
        progress: examPrepSheet.progress,
        weakPoints: examPrepSheet.weakPoints,
        updatedAt: examPrepSheet.updatedAt,
        categories: computeCategoryBreakdown(examPrepSheet.data),
        textSources,
      }
    : null;

  return { progress, makeup, actions, counseling, inquiries, clinic, review, slack, examPrep };
}

export async function getStudentExamScores(studentId: string) {
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("EXAM_SCORE", `student_notion_ids=cs.{${encodeURIComponent(studentId)}}`);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((a.exam_date as string) ?? "").localeCompare((b.exam_date as string) ?? ""))
      .slice(0, 100)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        date: (r.exam_date as string | null) ?? null,
        examName: (r.exam_name as string) ?? "",
        subject: (r.subject as string | null) ?? null,
        score: (r.score as number | null) ?? null,
      }));
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.EXAM_SCORE,
    filter: {
      property: "학생",
      relation: { contains: studentId },
    },
    sorts: [{ property: "날짜", direction: "ascending" }],
    page_size: 100,
  });
  return res.results.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    examName: getRichText(p, "시험명"),
    subject: getSelect(p, "과목"),
    score: getNumber(p, "점수"),
  }));
}

export type StudentPeriodReport = {
  studentId: string;
  studentName: string;
  school: string;
  grade: string | null;
  classNames: string[];
  parentPhone: string | null;
  from: string;
  to: string;
  loggedDays: number;
  attendanceRate: number | null; // 0~1, 기존 누적 rollup과 동일한 단위(present/total)
  homeworkRate: number | null;
  vocabPassRate: number | null;
  progressLog: { date: string; progress: string }[];
  examScores: { date: string; examName: string; subject: string | null; score: number | null }[];
};

// 학부모 발송용 학습현황 리포트(진도/과제/성취율) 한 학생분 — 기간은
// getStudentDailyRecords와 달리 화면에서 관리자가 고른 시작~종료일로
// Notion 쪽에서 직접 필터링해 불필요한 레코드를 내려받지 않는다.
// classById를 넘기면 listClasses() 재호출 없이 배치 조회에서 공유한다.
export async function getStudentPeriodReport(
  studentId: string,
  from: string,
  to: string,
  classById?: Map<string, string>
): Promise<StudentPeriodReport> {
  if (getDbProvider() === "postgres") {
    const encStudent = encodeURIComponent(studentId);
    const [student, dailyRows, examRows, resolvedClassById] = await Promise.all([
      getStudent(studentId),
      pgQueryRaw("DAILY_RECORD", `student_notion_ids=cs.{${encStudent}}&record_date=gte.${from}&record_date=lte.${to}`),
      pgQueryRaw("EXAM_SCORE", `student_notion_ids=cs.{${encStudent}}&exam_date=gte.${from}&exam_date=lte.${to}`),
      classById ? Promise.resolve(classById) : classNamePgMap(),
    ]);

    const daily = dailyRows
      .filter(pgNotArchived)
      .map((r) => ({
        date: (r.record_date as string) ?? "",
        attendance: (r.attendance as string | null) ?? null,
        homeworkDone: !!r.homework_done,
        vocabResult: (r.vocab_result as string | null) ?? null,
        progress: (r.progress_content as string) ?? "",
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const loggedDays = daily.length;
    // getMonthlyStudentMetrics와 동일한 기준("결석이 아니면 출석", 분모는
    // 기록된 전체 일수) — 다른 화면 누적 지표와 학부모 리포트 수치가
    // 어긋나 보이지 않게 그대로 재사용.
    const attendanceRate = loggedDays === 0 ? null : daily.filter((d) => d.attendance !== "결석").length / loggedDays;
    const homeworkRate = loggedDays === 0 ? null : daily.filter((d) => d.homeworkDone).length / loggedDays;
    const vocabPassRate = loggedDays === 0 ? null : daily.filter((d) => d.vocabResult === "통과").length / loggedDays;
    const progressLog = daily.filter((d) => d.progress.trim() !== "").map((d) => ({ date: d.date, progress: d.progress }));

    const examScores = examRows
      .filter(pgNotArchived)
      .map((r) => ({
        date: (r.exam_date as string) ?? "",
        examName: (r.exam_name as string) ?? "",
        subject: (r.subject as string | null) ?? null,
        score: (r.score as number | null) ?? null,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      studentId,
      studentName: student.name,
      school: student.school,
      grade: student.grade,
      classNames: student.classIds.map((id) => resolvedClassById.get(id) ?? "알수없음"),
      parentPhone: student.parentPhone,
      from,
      to,
      loggedDays,
      attendanceRate,
      homeworkRate,
      vocabPassRate,
      progressLog,
      examScores,
    };
  }

  const dateFilter = {
    and: [
      { property: "학생", relation: { contains: studentId } },
      { property: "날짜", date: { on_or_after: from } },
      { property: "날짜", date: { on_or_before: to } },
    ],
  };
  const [studentPage, dailyRecords, examRecords, resolvedClassById] = await Promise.all([
    notion.pages.retrieve({ page_id: studentId }),
    queryAllPages({ data_source_id: DB.DAILY_RECORD, filter: dateFilter }),
    queryAllPages({ data_source_id: DB.EXAM_SCORE, filter: dateFilter }),
    classById ? Promise.resolve(classById) : classNameMap(),
  ]);

  const daily = dailyRecords
    .map((p: any) => ({
      date: getDate(p, "날짜") ?? "",
      attendance: getSelect(p, "출결"),
      homeworkDone: getCheckbox(p, "과제여부"),
      vocabResult: getSelect(p, "단어테스트결과"),
      progress: getRichText(p, "진도내용"),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const loggedDays = daily.length;
  // 출석/과제/단어통과율은 getMonthlyStudentMetrics와 동일하게 "결석이
  // 아니면 출석"으로 세고, 분모는 기록된 전체 일수로 통일한다 — 다른
  // 화면의 누적 지표와 같은 기준이라야 학부모 리포트 수치가 대시보드와
  // 어긋나 보이지 않는다.
  const attendanceRate = loggedDays === 0 ? null : daily.filter((d) => d.attendance !== "결석").length / loggedDays;
  const homeworkRate = loggedDays === 0 ? null : daily.filter((d) => d.homeworkDone).length / loggedDays;
  const vocabPassRate = loggedDays === 0 ? null : daily.filter((d) => d.vocabResult === "통과").length / loggedDays;
  const progressLog = daily
    .filter((d) => d.progress.trim() !== "")
    .map((d) => ({ date: d.date, progress: d.progress }));

  const examScores = examRecords
    .map((p: any) => ({
      date: getDate(p, "날짜") ?? "",
      examName: getRichText(p, "시험명"),
      subject: getSelect(p, "과목"),
      score: getNumber(p, "점수"),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const classIds = getRelationIds(studentPage, "소속반");

  return {
    studentId,
    studentName: getTitle(studentPage, "이름"),
    school: getRichText(studentPage, "학교"),
    grade: getSelect(studentPage, "학년"),
    classNames: classIds.map((id) => resolvedClassById.get(id) ?? "알수없음"),
    parentPhone: getPhone(studentPage, "학부모연락처"),
    from,
    to,
    loggedDays,
    attendanceRate,
    homeworkRate,
    vocabPassRate,
    progressLog,
    examScores,
  };
}

export async function getStudentsPeriodReports(
  studentIds: string[],
  from: string,
  to: string
): Promise<StudentPeriodReport[]> {
  const classById = getDbProvider() === "postgres" ? await classNamePgMap() : await classNameMap();
  return Promise.all(studentIds.map((id) => getStudentPeriodReport(id, from, to, classById)));
}

// Aggregates 누적출석률 / 누적숙제제출률 per class, for the dashboard bar chart.
export async function getClassSummary() {
  const [classes, students] = await Promise.all([listClasses(), searchStudents("")]);
  return classes.map((c) => {
    const members = students.filter((s) => s.classIds.includes(c.id));
    const avg = (vals: (number | null)[]) => {
      const nums = vals.filter((v): v is number => v !== null);
      if (nums.length === 0) return null;
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    };
    return {
      classId: c.id,
      className: c.name,
      studentCount: members.length,
      attendanceRate: avg(members.map((m) => m.attendanceRate)),
      homeworkRate: avg(members.map((m) => m.homeworkRate)),
      vocabPassRate: avg(members.map((m) => m.vocabPassRate)),
    };
  });
}

// Per-class attendance/homework rate for one specific day (not cumulative),
// driving the ◀ 날짜 ▶ navigator on the dashboard.
export async function getClassSummaryByDate(date: string) {
  if (getDbProvider() === "postgres") {
    const [classes, records, counselingEntries] = await Promise.all([
      listClasses(),
      pgQueryRaw("DAILY_RECORD", `record_date=eq.${date}`),
      pgQueryRaw("COUNSELING", `record_date=eq.${date}`),
    ]);
    const byClass = new Map<string, Record<string, unknown>[]>();
    for (const r of records.filter(pgNotArchived)) {
      for (const classId of (r.class_notion_ids as string[] | undefined) ?? []) {
        if (!byClass.has(classId)) byClass.set(classId, []);
        byClass.get(classId)!.push(r);
      }
    }
    const counseledStudentIds = new Set<string>();
    for (const entry of counselingEntries.filter(pgNotArchived)) {
      for (const studentId of (entry.student_notion_ids as string[] | undefined) ?? []) {
        counseledStudentIds.add(studentId);
      }
    }
    return classes.map((c) => {
      const recs = byClass.get(c.id) ?? [];
      const total = recs.length;
      const present = recs.filter((r) => r.attendance !== "결석").length;
      const homeworkDone = recs.filter((r) => !!r.homework_done).length;
      const vocabPass = recs.filter((r) => r.vocab_result === "통과").length;
      const rosterSize = c.studentIds.length;
      const counseledInClass = c.studentIds.filter((id) => counseledStudentIds.has(id)).length;
      return {
        classId: c.id,
        className: c.name,
        recordCount: total,
        attendanceRate: total === 0 ? null : present / total,
        homeworkRate: total === 0 ? null : homeworkDone / total,
        vocabPassRate: total === 0 ? null : vocabPass / total,
        counselingRate: rosterSize === 0 ? null : counseledInClass / rosterSize,
      };
    });
  }
  const [classes, records, counselingEntries] = await Promise.all([
    listClasses(),
    queryAllPages({
      data_source_id: DB.DAILY_RECORD,
      filter: { property: "날짜", date: { equals: date } },
    }),
    queryAllPages({
      data_source_id: DB.COUNSELING,
      filter: { property: "날짜", date: { equals: date } },
    }),
  ]);

  const byClass = new Map<string, any[]>();
  for (const r of records) {
    const classIds = getRelationIds(r, "반");
    for (const classId of classIds) {
      if (!byClass.has(classId)) byClass.set(classId, []);
      byClass.get(classId)!.push(r);
    }
  }

  const counseledStudentIds = new Set<string>();
  for (const entry of counselingEntries) {
    for (const studentId of getRelationIds(entry, "학생")) {
      counseledStudentIds.add(studentId);
    }
  }

  return classes.map((c) => {
    const recs = byClass.get(c.id) ?? [];
    const total = recs.length;
    const present = recs.filter((r) => getSelect(r, "출결") !== "결석").length;
    const homeworkDone = recs.filter((r) => getCheckbox(r, "과제여부")).length;
    const vocabPass = recs.filter((r) => getSelect(r, "단어테스트결과") === "통과").length;
    const rosterSize = c.studentIds.length;
    const counseledInClass = c.studentIds.filter((id) => counseledStudentIds.has(id)).length;
    return {
      classId: c.id,
      className: c.name,
      recordCount: total,
      attendanceRate: total === 0 ? null : present / total,
      homeworkRate: total === 0 ? null : homeworkDone / total,
      vocabPassRate: total === 0 ? null : vocabPass / total,
      counselingRate: rosterSize === 0 ? null : counseledInClass / rosterSize,
    };
  });
}

// Students with the worst attendance rate so far this (KST) calendar month —
// drives the dashboard's default "학생검색" view before anything is typed.
// Per-student rates for this (KST) month — the dashboard sorts/slices this
// three different ways (출석률/단어통과율/과제수행률 tabs) rather than
// making three separate round trips.
export async function getMonthlyStudentMetrics() {
  const [y, m] = todayKST().split("-").map(Number);
  const monthStart = `${y}-${String(m).padStart(2, "0")}-01`;

  if (getDbProvider() === "postgres") {
    const [records, classes, names] = await Promise.all([
      pgQueryRaw("DAILY_RECORD", `record_date=gte.${monthStart}`),
      listClasses(),
      studentNameMap(),
    ]);
    const classNameById = new Map(classes.map((c) => [c.id, c.name]));
    type Agg = {
      attTotal: number;
      attPresent: number;
      vocabTotal: number;
      vocabPass: number;
      hwTotal: number;
      hwIncomplete: number;
      classId: string | null;
    };
    const byStudent = new Map<string, Agg>();
    for (const r of records.filter(pgNotArchived)) {
      const studentId = (r.student_notion_ids as string[] | undefined)?.[0];
      if (!studentId) continue;
      const cur: Agg = byStudent.get(studentId) ?? {
        attTotal: 0,
        attPresent: 0,
        vocabTotal: 0,
        vocabPass: 0,
        hwTotal: 0,
        hwIncomplete: 0,
        classId: (r.class_notion_ids as string[] | undefined)?.[0] ?? null,
      };
      cur.attTotal += 1;
      if (r.attendance !== "결석") cur.attPresent += 1;
      const voc = r.vocab_result as string | null;
      if (voc && voc !== "미응시") {
        cur.vocabTotal += 1;
        if (voc === "통과") cur.vocabPass += 1;
      }
      cur.hwTotal += 1;
      if (!r.homework_done) cur.hwIncomplete += 1;
      byStudent.set(studentId, cur);
    }
    return Array.from(byStudent.entries()).map(([studentId, v]) => ({
      studentId,
      studentName: names.get(studentId) ?? "-",
      className: v.classId ? classNameById.get(v.classId) ?? "-" : "-",
      recordCount: v.attTotal,
      attendanceRate: v.attTotal > 0 ? v.attPresent / v.attTotal : null,
      vocabPassRate: v.vocabTotal > 0 ? v.vocabPass / v.vocabTotal : null,
      homeworkRate: v.hwTotal > 0 ? (v.hwTotal - v.hwIncomplete) / v.hwTotal : null,
    }));
  }

  const [records, classes, names] = await Promise.all([
    queryAllPages({
      data_source_id: DB.DAILY_RECORD,
      filter: { property: "날짜", date: { on_or_after: monthStart } },
    }),
    listClasses(),
    studentNameMap(),
  ]);
  const classNameById = new Map(classes.map((c) => [c.id, c.name]));

  type Agg = {
    attTotal: number;
    attPresent: number;
    vocabTotal: number;
    vocabPass: number;
    hwTotal: number;
    hwIncomplete: number;
    classId: string | null;
  };
  const byStudent = new Map<string, Agg>();
  for (const r of records) {
    const studentId = getRelationIds(r, "학생")[0];
    if (!studentId) continue;
    const cur: Agg = byStudent.get(studentId) ?? {
      attTotal: 0,
      attPresent: 0,
      vocabTotal: 0,
      vocabPass: 0,
      hwTotal: 0,
      hwIncomplete: 0,
      classId: getRelationIds(r, "반")[0] ?? null,
    };
    cur.attTotal += 1;
    if (getSelect(r, "출결") !== "결석") cur.attPresent += 1;
    const voc = getSelect(r, "단어테스트결과");
    if (voc && voc !== "미응시") {
      cur.vocabTotal += 1;
      if (voc === "통과") cur.vocabPass += 1;
    }
    cur.hwTotal += 1;
    if (!getCheckbox(r, "과제여부")) cur.hwIncomplete += 1;
    byStudent.set(studentId, cur);
  }

  return Array.from(byStudent.entries()).map(([studentId, v]) => ({
    studentId,
    studentName: names.get(studentId) ?? "-",
    className: v.classId ? classNameById.get(v.classId) ?? "-" : "-",
    recordCount: v.attTotal,
    attendanceRate: v.attTotal > 0 ? v.attPresent / v.attTotal : null,
    vocabPassRate: v.vocabTotal > 0 ? v.vocabPass / v.vocabTotal : null,
    homeworkRate: v.hwTotal > 0 ? (v.hwTotal - v.hwIncomplete) / v.hwTotal : null,
  }));
}

// Donut-chart data: this (KST) month's 출결/단어테스트결과 breakdown across
// every DB④ record, for the dashboard's "이번달 현황" pies.
export async function getMonthlyOutcomeBreakdown(month?: string) {
  const [y, m] = (month ?? todayKST().slice(0, 7)).split("-").map(Number);
  const monthStart = `${y}-${String(m).padStart(2, "0")}-01`;
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const nextMonthStart = `${nextY}-${String(nextM).padStart(2, "0")}-01`;
  if (getDbProvider() === "postgres") {
    const [records, counselingEntries] = await Promise.all([
      pgQueryRaw("DAILY_RECORD", `record_date=gte.${monthStart}&record_date=lt.${nextMonthStart}`),
      pgQueryRaw("COUNSELING", `record_date=gte.${monthStart}&record_date=lt.${nextMonthStart}`),
    ]);
    const attendance = { 출석: 0, 지각: 0, 결석: 0 };
    const vocab = { 통과: 0, 재시험: 0, 미응시: 0 };
    const homework = { 완료: 0, 미완료: 0 };
    for (const r of records.filter(pgNotArchived)) {
      const att = r.attendance as keyof typeof attendance | null;
      if (att && att in attendance) attendance[att] += 1;
      const voc = r.vocab_result as keyof typeof vocab | null;
      if (voc && voc in vocab) vocab[voc] += 1;
      if (r.homework_done) homework.완료 += 1;
      else homework.미완료 += 1;
    }
    const counselingByCounselor: Record<string, number> = {};
    for (const entry of counselingEntries.filter(pgNotArchived)) {
      const counselor = (entry.counselor as string) || "미지정";
      counselingByCounselor[counselor] = (counselingByCounselor[counselor] ?? 0) + 1;
    }
    return { attendance, vocab, homework, counselingByCounselor };
  }

  const dateFilter = {
    and: [
      { property: "날짜", date: { on_or_after: monthStart } },
      { property: "날짜", date: { before: nextMonthStart } },
    ],
  };

  const [records, counselingEntries] = await Promise.all([
    queryAllPages({ data_source_id: DB.DAILY_RECORD, filter: dateFilter }),
    queryAllPages({ data_source_id: DB.COUNSELING, filter: dateFilter }),
  ]);

  const attendance = { 출석: 0, 지각: 0, 결석: 0 };
  const vocab = { 통과: 0, 재시험: 0, 미응시: 0 };
  const homework = { 완료: 0, 미완료: 0 };
  for (const r of records) {
    const att = getSelect(r, "출결") as keyof typeof attendance | null;
    if (att && att in attendance) attendance[att] += 1;
    const voc = getSelect(r, "단어테스트결과") as keyof typeof vocab | null;
    if (voc && voc in vocab) vocab[voc] += 1;
    if (getCheckbox(r, "과제여부")) homework.완료 += 1;
    else homework.미완료 += 1;
  }

  const counselingByCounselor: Record<string, number> = {};
  for (const entry of counselingEntries) {
    const counselor = getRichText(entry, "상담자") || "미지정";
    counselingByCounselor[counselor] = (counselingByCounselor[counselor] ?? 0) + 1;
  }

  return { attendance, vocab, homework, counselingByCounselor };
}

// 원장 대시보드용 — getMonthlyOutcomeBreakdown과 동일한 집계 로직을 한 날짜
// (기본: 오늘)로만 좁힌 것. 기존 함수는 건드리지 않고 나란히 추가한 읽기전용
// 헬퍼로, DB⑤일일기록 하나만 조회한다(쓰기 없음).
export async function getDailyOutcomeBreakdown(date: string) {
  if (getDbProvider() === "postgres") {
    const records = (await pgQueryRaw("DAILY_RECORD", `record_date=eq.${date}`)).filter(pgNotArchived);
    const attendance = { 출석: 0, 지각: 0, 결석: 0 };
    const vocab = { 통과: 0, 재시험: 0, 미응시: 0 };
    const homework = { 완료: 0, 미완료: 0 };
    for (const r of records) {
      const att = r.attendance as keyof typeof attendance | null;
      if (att && att in attendance) attendance[att] += 1;
      const voc = r.vocab_result as keyof typeof vocab | null;
      if (voc && voc in vocab) vocab[voc] += 1;
      if (r.homework_done) homework.완료 += 1;
      else homework.미완료 += 1;
    }
    return { attendance, vocab, homework };
  }
  const records = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: { property: "날짜", date: { equals: date } },
  });

  const attendance = { 출석: 0, 지각: 0, 결석: 0 };
  const vocab = { 통과: 0, 재시험: 0, 미응시: 0 };
  const homework = { 완료: 0, 미완료: 0 };
  for (const r of records) {
    const att = getSelect(r, "출결") as keyof typeof attendance | null;
    if (att && att in attendance) attendance[att] += 1;
    const voc = getSelect(r, "단어테스트결과") as keyof typeof vocab | null;
    if (voc && voc in vocab) vocab[voc] += 1;
    if (getCheckbox(r, "과제여부")) homework.완료 += 1;
    else homework.미완료 += 1;
  }
  return { attendance, vocab, homework };
}

export type DailyOutcomeStudent = {
  studentId: string;
  studentName: string;
  school: string;
  grade: string | null;
  className: string;
  status?: string;
};

// 원장 대시보드 "오늘 결석"/"미완료 과제" 타일의 더보기 팝업용 — 이름까지
// 필요해서 집계 카운트만 내는 getDailyOutcomeBreakdown과는 별도로 둔다.
// getAbsenceReviewData와 달리 순수 조회만 하고 보강요청을 만들지 않는다.
export async function getDailyOutcomeDetail(date: string): Promise<{
  absentStudents: DailyOutcomeStudent[];
  incompleteHomeworkStudents: DailyOutcomeStudent[];
  vocabRetestStudents: DailyOutcomeStudent[];
  attendedStudents: DailyOutcomeStudent[];
}> {
  if (getDbProvider() === "postgres") {
    const [records, students, classes] = await Promise.all([
      pgQueryRaw("DAILY_RECORD", `record_date=eq.${date}`),
      searchStudents(""),
      listClasses(),
    ]);
    const studentMap = new Map(students.map((s) => [s.id, s]));
    const classMap = new Map(classes.map((c) => [c.id, c]));

    function resolvePg(r: Record<string, unknown>): DailyOutcomeStudent | null {
      const studentId = (r.student_notion_ids as string[] | undefined)?.[0];
      if (!studentId) return null;
      const student = studentMap.get(studentId);
      const classId = (r.class_notion_ids as string[] | undefined)?.[0];
      const cls = classId ? classMap.get(classId) : undefined;
      return {
        studentId,
        studentName: student?.name ?? "-",
        school: student?.school ?? "",
        grade: student?.grade ?? null,
        className: cls ? stripClassSuffix(cls.name) : "-",
      };
    }

    const absentStudents: DailyOutcomeStudent[] = [];
    const incompleteHomeworkStudents: DailyOutcomeStudent[] = [];
    const vocabRetestStudents: DailyOutcomeStudent[] = [];
    const attendedStudents: DailyOutcomeStudent[] = [];
    for (const r of records.filter(pgNotArchived)) {
      const status = r.attendance as string | null;
      if (status === "결석") {
        const s = resolvePg(r);
        if (s) absentStudents.push(s);
      }
      if (status === "출석" || status === "지각") {
        const s = resolvePg(r);
        if (s) attendedStudents.push({ ...s, status });
      }
      if (!r.homework_done) {
        const s = resolvePg(r);
        if (s) incompleteHomeworkStudents.push(s);
      }
      if (r.vocab_result === "재시험") {
        const s = resolvePg(r);
        if (s) vocabRetestStudents.push(s);
      }
    }
    return { absentStudents, incompleteHomeworkStudents, vocabRetestStudents, attendedStudents };
  }

  const [records, students, classes] = await Promise.all([
    queryAllPages({
      data_source_id: DB.DAILY_RECORD,
      filter: { property: "날짜", date: { equals: date } },
    }),
    searchStudents(""),
    listClasses(),
  ]);
  const studentMap = new Map(students.map((s) => [s.id, s]));
  const classMap = new Map(classes.map((c) => [c.id, c]));

  function resolve(r: any): DailyOutcomeStudent | null {
    const studentId = getRelationIds(r, "학생")[0];
    if (!studentId) return null;
    const student = studentMap.get(studentId);
    const classId = getRelationIds(r, "반")[0];
    const cls = classId ? classMap.get(classId) : undefined;
    return {
      studentId,
      studentName: student?.name ?? "-",
      school: student?.school ?? "",
      grade: student?.grade ?? null,
      className: cls ? stripClassSuffix(cls.name) : "-",
    };
  }

  const absentStudents: DailyOutcomeStudent[] = [];
  const incompleteHomeworkStudents: DailyOutcomeStudent[] = [];
  const vocabRetestStudents: DailyOutcomeStudent[] = [];
  const attendedStudents: DailyOutcomeStudent[] = [];
  for (const r of records as any[]) {
    const status = getSelect(r, "출결");
    if (status === "결석") {
      const s = resolve(r);
      if (s) absentStudents.push(s);
    }
    if (status === "출석" || status === "지각") {
      const s = resolve(r);
      if (s) attendedStudents.push({ ...s, status });
    }
    if (!getCheckbox(r, "과제여부")) {
      const s = resolve(r);
      if (s) incompleteHomeworkStudents.push(s);
    }
    if (getSelect(r, "단어테스트결과") === "재시험") {
      const s = resolve(r);
      if (s) vocabRetestStudents.push(s);
    }
  }
  return { absentStudents, incompleteHomeworkStudents, vocabRetestStudents, attendedStudents };
}

// "오늘의 일정": alarms + new-student events + makeup/retest sessions due today.
// Grade strings look like "중2"/"고1" — several 오늘의 일정 sections only
// want the trailing digit ("2"/"1"), not the level prefix.
function gradeDigits(grade: string | null): string {
  return (grade ?? "").replace(/\D/g, "");
}

async function classInfoMap(): Promise<Map<string, { days: string[]; time: string }>> {
  const classes = await listClasses();
  return new Map(classes.map((c) => [c.id, { days: c.days, time: c.time }]));
}

async function staffNameMap(): Promise<Map<string, string>> {
  const results = await queryAllPages({ data_source_id: DB.STAFF });
  return new Map(results.map((p: any) => [p.id, getTitle(p, "이름")]));
}

export async function getTodaySchedule(today: string, viewerStaffId?: string) {
  if (getDbProvider() === "postgres") {
    const [alarmRows, firstDayRows, todoRows, counselingRows, inboxByDateRows, inboxByRangeRows, names, classMap, staffMap, studentBrief] =
      await Promise.all([
        pgQueryRaw("STUDENT", `action_alarm_on=eq.${today}`),
        pgQueryRaw("STUDENT", `attendance_started_on=eq.${today}`),
        pgQueryRaw("TODO", `due_date=eq.${today}`),
        pgQueryRaw("COUNSELING", `record_date=eq.${today}`),
        pgQueryRaw("ADMIN_INBOX", `start_date=eq.${today}`),
        pgQueryRaw("ADMIN_INBOX", `start_date=lte.${today}&end_date=gte.${today}`),
        studentNameMap(),
        classInfoMap(),
        pgStaffNameMap(),
        studentBriefMap(),
      ]);

    const alarms = alarmRows.filter(pgNotArchived).map((r) => ({
      id: (r.notion_id as string | null) ?? (r.id as string),
      studentName: (r.name as string) ?? "",
      school: (r.school as string) ?? "",
      content: (r.action as string) ?? "",
      counselor: (r.action_assignee_text as string) ?? "",
      status: (r.status as string | null) ?? null,
    }));

    const firstDays = firstDayRows.filter(pgNotArchived).map((r) => {
      const classId = (r.class_notion_ids as string[] | undefined)?.[0];
      const classInfo = classId ? classMap.get(classId) : undefined;
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        studentName: (r.name as string) ?? "",
        school: (r.school as string) ?? "",
        gradeNum: gradeDigits((r.grade as string | null) ?? null),
        classTime: classInfo ? formatClassSchedule(classInfo.days, classInfo.time) : "",
        status: (r.status as string | null) ?? null,
      };
    });

    const byTypesPg = (types: string[]) =>
      todoRows
        .filter(pgNotArchived)
        .filter((r) => types.includes((r.type as string) ?? ""))
        .map((r) => {
          const studentId = (r.student_notion_ids as string[] | undefined)?.[0];
          const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
          const info = studentId ? studentBrief.get(studentId) : undefined;
          return {
            id: (r.notion_id as string | null) ?? (r.id as string),
            title: (r.title as string) ?? "",
            time: (r.time_text as string) ?? "",
            memo: (r.memo as string) ?? "",
            studentName: studentId ? names.get(studentId) ?? "-" : "-",
            school: info?.school ?? "",
            gradeNum: info?.gradeNum ?? "",
            owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
            done: !!r.complete,
            status: info?.status ?? null,
          };
        });

    const counseling = counselingRows
      .filter(pgNotArchived)
      .map((r) => {
        const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
        const brief = studentId ? studentBrief.get(studentId) : undefined;
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.record_date as string | null) ?? null,
          studentId,
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          school: brief?.school ?? "",
          grade: brief?.grade ?? null,
          gradeNum: brief?.gradeNum ?? "",
          counselor: (r.counselor as string) ?? "",
          transcript: (r.transcript as string) ?? "",
          content: (r.content as string) ?? "",
          followUp: (r.follow_up as string) ?? "",
          enteredBy: (r.entered_by as string) ?? "",
          status: brief?.status ?? null,
        };
      });

    const inquiryMap = new Map<string, any>();
    for (const r of [...inboxByDateRows, ...inboxByRangeRows].filter(pgNotArchived)) {
      const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
      const brief = studentId ? studentBrief.get(studentId) : undefined;
      const id = (r.notion_id as string | null) ?? (r.id as string);
      inquiryMap.set(id, {
        id,
        date: (r.start_date as string | null) ?? null,
        endDate: (r.end_date as string | null) ?? null,
        studentId,
        studentName: studentId ? names.get(studentId) ?? "-" : "전체",
        school: brief?.school ?? "",
        grade: brief?.grade ?? null,
        gradeNum: brief?.gradeNum ?? "",
        type: (r.input_type as string | null) ?? null,
        content: (r.content as string) ?? "",
        done: !!r.complete,
        owner: (r.owner_text as string) ?? "",
        enteredBy: (r.entered_by as string) ?? "",
        status: brief?.status ?? null,
      });
    }

    const personalTodos = viewerStaffId
      ? todoRows
          .filter(pgNotArchived)
          .filter((r) => (r.type as string) === "개인할일" && ((r.staff_notion_ids as string[] | undefined) ?? []).includes(viewerStaffId))
          .map((r) => ({ id: (r.notion_id as string | null) ?? (r.id as string), title: (r.title as string) ?? "", done: !!r.complete }))
      : [];

    return {
      alarms,
      firstDays,
      newStudentEvents: byTypesPg(["신입생상담", "레벨체크"]),
      makeupClasses: byTypesPg(["보강"]),
      retests: byTypesPg(["재시"]),
      clinicTasks: byTypesPg(["클리닉"]),
      reviewTasks: byTypesPg(["복습"]),
      personalTodos,
      counseling,
      inquiries: Array.from(inquiryMap.values()),
    };
  }

  const [alarmStudents, firstDayStudents, todoResults, counselingResults, inquiriesByDate, inquiriesByRange, names, classMap, staffMap] =
    await Promise.all([
      queryAllPages({
        data_source_id: DB.STUDENT,
        filter: { property: "조치알람일", date: { equals: today } },
      }),
      queryAllPages({
        data_source_id: DB.STUDENT,
        filter: { property: "등원일", date: { equals: today } },
      }),
      queryAllPages({
        data_source_id: DB.TODO,
        filter: { property: "예정일", date: { equals: today } },
      }),
      queryAllPages({
        data_source_id: DB.COUNSELING,
        filter: { property: "날짜", date: { equals: today } },
      }),
      queryAllPages({
        data_source_id: DB.ADMIN_INBOX,
        filter: { property: "날짜", date: { equals: today } },
      }),
      // 결석예정처럼 시작일~종료일로 걸쳐있는 문의는 시작일이 오늘이 아니어도
      // 오늘이 그 구간에 포함되면 "오늘의 일정"에 나와야 한다.
      queryAllPages({
        data_source_id: DB.ADMIN_INBOX,
        filter: {
          and: [
            { property: "날짜", date: { on_or_before: today } },
            { property: "종료일", date: { on_or_after: today } },
          ],
        },
      }),
      studentNameMap(),
      classInfoMap(),
      staffNameMap(),
    ]);

  const alarms = alarmStudents.map((p: any) => ({
    id: p.id,
    studentName: getTitle(p, "이름"),
    school: getRichText(p, "학교"),
    content: getRichText(p, "조치"),
    counselor: getRichText(p, "조치담당자"),
    status: getSelect(p, "상태"),
  }));

  const firstDays = firstDayStudents.map((p: any) => {
    const classId = getRelationIds(p, "소속반")[0];
    const cls = classId ? classMap.get(classId) : undefined;
    return {
      id: p.id,
      studentName: getTitle(p, "이름"),
      school: getRichText(p, "학교"),
      gradeNum: gradeDigits(getSelect(p, "학년")),
      classTime: cls ? formatClassSchedule(cls.days, cls.time) : "",
      status: getSelect(p, "상태"),
    };
  });

  const byTypes = (types: string[]) =>
    todoResults
      .filter((p: any) => types.includes(getSelect(p, "유형") ?? ""))
      .map((p: any) => {
        const studentId = getRelationIds(p, "관련학생")[0];
        const ownerId = getRelationIds(p, "담당자")[0];
        return {
          id: p.id,
          title: getTitle(p, "제목"),
          time: getRichText(p, "시간"),
          memo: getRichText(p, "메모"),
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          school: "", // filled in below once we know the student
          gradeNum: "",
          owner: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
          done: getCheckbox(p, "완료여부"),
          _studentId: studentId as string | undefined,
        };
      });

  // byTypes only has the name from studentNameMap (id->name); pull
  // school/grade/status for those rows from a second full-student pass.
  const studentBrief = await studentBriefMap();
  const withStudentInfo = (items: ReturnType<typeof byTypes>) =>
    items.map(({ _studentId, ...rest }) => {
      const info = _studentId ? studentBrief.get(_studentId) : undefined;
      return { ...rest, school: info?.school ?? "", gradeNum: info?.gradeNum ?? "", status: info?.status ?? null };
    });

  const counseling = counselingResults.map((p: any) => {
    const studentId = getRelationIds(p, "학생")[0] ?? null;
    const brief = studentId ? studentBrief.get(studentId) : undefined;
    return {
      id: p.id,
      date: getDate(p, "날짜"),
      studentId,
      studentName: studentId ? names.get(studentId) ?? "-" : "-",
      school: brief?.school ?? "",
      grade: brief?.grade ?? null,
      gradeNum: brief?.gradeNum ?? "",
      counselor: getRichText(p, "상담자"),
      transcript: getRichText(p, "전사내용"),
      content: getRichText(p, "상담내용"),
      followUp: getRichText(p, "후속조치"),
      enteredBy: getRichText(p, "입력자"),
      status: brief?.status ?? null,
    };
  });

  const inquiryMap = new Map<string, any>();
  for (const p of [...inquiriesByDate, ...inquiriesByRange] as any[]) {
    const studentId = getRelationIds(p, "대상학생")[0] ?? null;
    const brief = studentId ? studentBrief.get(studentId) : undefined;
    inquiryMap.set(p.id, {
      id: p.id,
      date: getDate(p, "날짜"),
      endDate: getDate(p, "종료일"),
      studentId,
      studentName: studentId ? names.get(studentId) ?? "-" : "전체",
      school: brief?.school ?? "",
      grade: brief?.grade ?? null,
      gradeNum: brief?.gradeNum ?? "",
      type: getSelect(p, "입력유형"),
      content: getRichText(p, "내용"),
      done: getCheckbox(p, "처리완료"),
      owner: getRichText(p, "담당자"),
      enteredBy: getRichText(p, "입력자"),
      status: brief?.status ?? null,
    });
  }

  // 본인만 보는 개인 할일 — 같은 DB⑱를 쓰되 유형="개인할일" + 담당자=조회한
  // 본인으로 걸러낸다. viewerStaffId는 항상 세션에서 읽은 값만 받으므로(클라
  // 이언트가 다른 사람 id를 넘겨도 서버가 무시), 다른 직원의 목록이 섞여
  // 보일 일이 없다.
  const personalTodos = viewerStaffId
    ? (todoResults as any[])
        .filter((p) => getSelect(p, "유형") === "개인할일" && getRelationIds(p, "담당자").includes(viewerStaffId))
        .map((p) => ({ id: p.id, title: getTitle(p, "제목"), done: getCheckbox(p, "완료여부") }))
    : [];

  return {
    alarms,
    firstDays,
    newStudentEvents: withStudentInfo(byTypes(["신입생상담", "레벨체크"])),
    makeupClasses: withStudentInfo(byTypes(["보강"])),
    retests: withStudentInfo(byTypes(["재시"])),
    clinicTasks: withStudentInfo(byTypes(["클리닉"])),
    reviewTasks: withStudentInfo(byTypes(["복습"])),
    personalTodos,
    counseling,
    inquiries: Array.from(inquiryMap.values()),
  };
}

// ---- 개인 할일 (DB⑱, 유형=개인할일) ----
// 본인만 보이는 체크리스트 — 자연어 입력의 "/to do list" 명령이나 오늘의
// 일정 카드의 빠른등록에서 만든다.
export async function createPersonalTodo(input: { staffId: string; content: string; date: string }) {
  if (getDbProvider() === "postgres") {
    const staffPgId = await pgResolveRelationId("STAFF", input.staffId);
    const row = await pgInsertRow("TODO", {
      title: input.content,
      type: "개인할일",
      staff_notion_ids: [input.staffId],
      staff_id: staffPgId,
      due_date: input.date,
      complete: false,
      priority: "보통",
    });
    fireAndForget("notion:createPersonalTodo", async () => {
      const created = await notion.pages.create({
        parent: { data_source_id: DB.TODO } as any,
        properties: {
          제목: { title: [{ text: { content: input.content } }] },
          유형: { select: { name: "개인할일" } },
          담당자: { relation: [{ id: input.staffId }] },
          예정일: { date: { start: input.date } },
          완료여부: { checkbox: false },
          우선순위: { select: { name: "보통" } },
        } as any,
      });
      await pgSetNotionId("TODO", row.id, created.id);
    });
    return;
  }
  const created = await notion.pages.create({
    parent: { data_source_id: DB.TODO } as any,
    properties: {
      제목: { title: [{ text: { content: input.content } }] },
      유형: { select: { name: "개인할일" } },
      담당자: { relation: [{ id: input.staffId }] },
      예정일: { date: { start: input.date } },
      완료여부: { checkbox: false },
      우선순위: { select: { name: "보통" } },
    } as any,
  });
  await dualWriteEntity("TODO", created);
}

export async function updatePersonalTodo(id: string, input: { content?: string; date?: string }) {
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.content !== undefined) patch.title = input.content;
    if (input.date) patch.due_date = input.date;
    await pgPatchByNotionId("TODO", id, patch);
    fireAndForget("notion:updatePersonalTodo", () => {
      const properties: any = {};
      if (input.content !== undefined) properties["제목"] = { title: [{ text: { content: input.content } }] };
      if (input.date) properties["예정일"] = { date: { start: input.date } };
      return notion.pages.update({ page_id: id, properties });
    });
    return;
  }
  const properties: any = {};
  if (input.content !== undefined) properties["제목"] = { title: [{ text: { content: input.content } }] };
  if (input.date) properties["예정일"] = { date: { start: input.date } };
  const updated = await notion.pages.update({ page_id: id, properties });
  await dualWriteEntity("TODO", updated);
}

async function studentBriefMap(): Promise<
  Map<string, { school: string; grade: string | null; gradeNum: string; status: string | null }>
> {
  const students = await searchStudents("");
  return new Map(
    students.map((s) => [s.id, { school: s.school, grade: s.grade, gradeNum: gradeDigits(s.grade), status: s.status }])
  );
}

// Full (not digit-only) school/grade, for the "이름 학교(학년) 내용" single-line
// list rows on 행정실/상담일지.
async function studentSchoolGradeMap(): Promise<Map<string, { school: string; grade: string | null }>> {
  const students = await searchStudents("");
  return new Map(students.map((s) => [s.id, { school: s.school, grade: s.grade }]));
}

type PerStudentFlags = {
  vocabFail: boolean;
  homeworkIncomplete: boolean;
  absent: boolean;
  late?: boolean;
  individualNotice?: string;
  scores?: AchievementScore[];
};

type CreateClassProgressInput = {
  classId: string;
  date: string;
  subjects: string[];
  progress: string;
  homework: string;
  nextAssignment: string;
  notice: string;
  perStudent: Record<string, PerStudentFlags>;
  briefingTexts?: Record<string, string>;
  // Students called up from a different class for a one-off individual
  // record (e.g. a makeup or guest attendee), in addition to the class's
  // own roster.
  extraStudentIds?: string[];
  // 학생 복습 자동화: 0/undefined면 생성하지 않고, N이면 오늘 배운 내용을
  // N일 뒤 "복습" 할일로 자동 예약해 "오늘의 일정"에 뜨게 한다.
  reviewDays?: number;
  // 같은 반을 같은 날 여러 선생님이 교시를 나눠 들어갈 때, 각 교시의 진도
  // 기록이 서로 덮어쓰지 않도록 구분하는 값("1교시"/"2교시" 등). 대부분의
  // 반(교시를 나누지 않는)은 비워두면 기존과 동일하게 동작한다.
  period?: string;
};

// postgres-primary 경로(수업진도/출결, staff.md PART 13). Postgres write
// 성공을 기준으로 삼고, Notion은 fireAndForget best-effort 미러로 격리한다
// — 강사가 매 교시 쓰는 핵심 입력이 Notion 성공 여부에 더 이상 의존하지
// 않는다. 학생별 daily_record/briefing 생성은 Promise.allSettled로 병렬
// 처리해 한 학생의 오류가 나머지 학생 기록 저장을 막지 않게 하되(부분
// 성공은 그대로 Postgres에 남는다 — "조용히 누락" 방지를 위해 실패한
// 학생은 명시적으로 에러에 모아 던진다), 반별진도(class_progress) 자체는
// 먼저 만들어 학생 기록들이 항상 유효한 progress row를 가리키게 한다.
async function createClassProgressPg(input: CreateClassProgressInput) {
  const classes = await listClasses();
  const cls = classes.find((c) => c.id === input.classId);
  if (!cls) throw new Error("반을 찾을 수 없습니다.");
  const studentIds = Array.from(new Set([...cls.studentIds, ...(input.extraStudentIds ?? [])]));

  const [classPgId, studentNames, studentPgIdMap] = await Promise.all([
    pgResolveRelationId("CLASS", input.classId),
    pgStudentNameMap(),
    pgResolveRelationIds("STUDENT", studentIds),
  ]);

  const progressRow = await pgInsertRow("CLASS_PROGRESS", {
    title: `${input.date} ${cls.name}${input.period ? ` ${input.period}` : ""} 진도`,
    class_id: classPgId,
    class_notion_ids: [input.classId],
    record_date: input.date,
    subjects: input.subjects,
    progress_content: input.progress,
    homework_content: input.homework,
    next_test: input.nextAssignment,
    notice: input.notice,
    period: input.period || null,
    student_records_created: false,
  });
  console.log("[postgres-primary] createClassProgress: postgres write ok", { id: progressRow.id, classId: input.classId, date: input.date });
  const progressDisplayId = progressRow.id;

  type PerStudentResult = {
    studentId: string;
    studentName: string;
    flags: PerStudentFlags;
    dailyRow: { id: string; notion_id: string | null };
    briefingRow: { id: string; notion_id: string | null };
    briefingText: string;
    reviewTaskRow: { id: string; notion_id: string | null } | null;
  };

  const settled = await Promise.allSettled<PerStudentResult>(
    studentIds.map(async (studentId): Promise<PerStudentResult> => {
      const studentName = studentNames.get(studentId) ?? "";
      const flags: PerStudentFlags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
      const dailyRow = await pgInsertRow("DAILY_RECORD", {
        title: `${studentName} ${input.date}`,
        student_id: studentPgIdMap.get(studentId) ?? null,
        student_notion_ids: [studentId],
        class_notion_ids: [input.classId],
        record_date: input.date,
        progress_content: input.progress,
        attendance: flags.absent ? "결석" : flags.late ? "지각" : "출석",
        homework_done: !flags.homeworkIncomplete,
        vocab_result: flags.vocabFail ? "재시험" : "통과",
        class_progress_notion_ids: [progressDisplayId],
        note: flags.individualNotice ?? "",
        achievement: serializeAchievementScores(flags.scores ?? []),
      });

      const briefingText =
        input.briefingTexts?.[studentId] ??
        formatBriefingText({
          date: input.date,
          subjects: input.subjects,
          className: cls.name,
          studentName,
          progress: input.progress,
          homework: input.homework,
          nextAssignment: input.nextAssignment,
          notice: input.notice,
          vocabFail: flags.vocabFail,
          homeworkIncomplete: flags.homeworkIncomplete,
          absent: flags.absent,
          individualNotice: flags.individualNotice,
          scores: (flags.scores ?? []).map((s) => ({ type: s.type, raw: achievementScoreToRaw(s) })),
        });
      const briefingRow = await pgInsertRow("BRIEFING", {
        title: `${studentName} 데일리브리핑 ${input.date}`,
        student_id: studentPgIdMap.get(studentId) ?? null,
        student_notion_ids: [studentId],
        record_date: input.date,
        briefing_type: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항",
        content: briefingText,
      });

      let reviewTaskRow: { id: string; notion_id: string | null } | null = null;
      if (input.reviewDays && input.reviewDays > 0) {
        reviewTaskRow = await pgInsertRow("TODO", {
          title: `복습 - ${studentName}`,
          type: "복습",
          student_notion_ids: [studentId],
          class_notion_ids: [input.classId],
          due_date: addDaysToDate(input.date, input.reviewDays),
          memo: input.progress,
          complete: false,
          priority: "보통",
        });
      }

      return { studentId, studentName, flags, dailyRow, briefingRow, briefingText, reviewTaskRow };
    })
  );

  const succeeded: PerStudentResult[] = [];
  const failedStudentIds: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") succeeded.push(r.value);
    else failedStudentIds.push(studentIds[i]);
  });
  if (failedStudentIds.length > 0) {
    const failedNames = failedStudentIds.map((id) => studentNames.get(id) ?? id).join(", ");
    console.error("[postgres-primary] createClassProgress: 일부 학생 기록 저장 실패", { progressId: progressDisplayId, failedStudentIds });
    // 이미 성공한 학생들의 daily_record/briefing은 그대로 Postgres에 남아있다
    // (아래에서 progress row에 반영) — 실패한 학생만 명시적으로 알려서 조용히
    // 누락되지 않게 한다. 재시도는 checkInAttendance/updateClassProgress가
    // "이미 있는 학생은 건드리지 않는다" 규칙이라 안전하게 이어서 할 수 있다.
    await pgPatchById("CLASS_PROGRESS", progressRow.id, {
      student_records_created: succeeded.length > 0,
      daily_record_notion_ids: succeeded.map((s) => s.dailyRow.id),
    });
    throw new Error(`다음 학생 기록 저장에 실패했습니다: ${failedNames} (나머지 ${succeeded.length}명은 저장됨)`);
  }

  await pgPatchById("CLASS_PROGRESS", progressRow.id, {
    student_records_created: true,
    daily_record_notion_ids: succeeded.map((s) => s.dailyRow.id),
  });

  fireAndForget("notion:createClassProgress", async () => {
    const classPage: any = await notion.pages.retrieve({ page_id: input.classId }).catch(() => null);
    const className = classPage ? getTitle(classPage, "반이름") : cls.name;
    const progressPage = await notion.pages.create({
      parent: { data_source_id: DB.CLASS_PROGRESS } as any,
      properties: {
        제목: { title: [{ text: { content: `${input.date} ${className}${input.period ? ` ${input.period}` : ""} 진도` } }] },
        반: { relation: [{ id: input.classId }] },
        날짜: { date: { start: input.date } },
        수업과목: { multi_select: input.subjects.map((name) => ({ name })) },
        진도내용: { rich_text: [{ text: { content: input.progress } }] },
        과제내용: { rich_text: [{ text: { content: input.homework } }] },
        다음시간테스트: { rich_text: [{ text: { content: input.nextAssignment } }] },
        전달사항: { rich_text: [{ text: { content: input.notice } }] },
        ...(input.period ? { 교시: { select: { name: input.period } } } : {}),
      } as any,
    });
    await pgSetNotionId("CLASS_PROGRESS", progressRow.id, progressPage.id);

    await Promise.all(
      succeeded.map(async ({ studentId, studentName, flags, dailyRow, briefingRow, briefingText, reviewTaskRow }) => {
        const daily = await notion.pages.create({
          parent: { data_source_id: DB.DAILY_RECORD } as any,
          properties: {
            제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
            학생: { relation: [{ id: studentId }] },
            반: { relation: [{ id: input.classId }] },
            날짜: { date: { start: input.date } },
            진도내용: { rich_text: [{ text: { content: input.progress } }] },
            출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
            과제여부: { checkbox: !flags.homeworkIncomplete },
            단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
            반별진도원본: { relation: [{ id: progressPage.id }] },
            비고: { rich_text: [{ text: { content: flags.individualNotice ?? "" } }] },
            성취사항: { rich_text: [{ text: { content: serializeAchievementScores(flags.scores ?? []) } }] },
          } as any,
        });
        await pgSetNotionId("DAILY_RECORD", dailyRow.id, daily.id);

        const briefing = await notion.pages.create({
          parent: { data_source_id: DB.BRIEFING } as any,
          properties: {
            제목: { title: [{ text: { content: `${studentName} 데일리브리핑 ${input.date}` } }] },
            학생: { relation: [{ id: studentId }] },
            날짜: { date: { start: input.date } },
            브리핑유형: { select: { name: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항" } },
            브리핑내용: { rich_text: [{ text: { content: briefingText } }] },
          } as any,
        });
        await pgSetNotionId("BRIEFING", briefingRow.id, briefing.id);

        if (reviewTaskRow) {
          const reviewPage = await notion.pages.create({
            parent: { data_source_id: DB.TODO } as any,
            properties: {
              제목: { title: [{ text: { content: `복습 - ${studentName}` } }] },
              유형: { select: { name: "복습" } },
              관련학생: { relation: [{ id: studentId }] },
              관련반: { relation: [{ id: input.classId }] },
              예정일: { date: { start: addDaysToDate(input.date, input.reviewDays!) } },
              메모: { rich_text: [{ text: { content: input.progress } }] },
              완료여부: { checkbox: false },
              우선순위: { select: { name: "보통" } },
            } as any,
          });
          await pgSetNotionId("TODO", reviewTaskRow.id, reviewPage.id);
        }
      })
    );

    console.log("[postgres-primary] createClassProgress: notion mirror synced", { id: progressRow.id, notionId: progressPage.id });
  });

  return {
    progressPageId: progressDisplayId,
    studentCount: succeeded.length,
    briefingCount: succeeded.length,
  };
}

export async function createClassProgress(input: CreateClassProgressInput) {
  if (getDbProvider() === "postgres") return createClassProgressPg(input);
  const classPage: any = await notion.pages.retrieve({ page_id: input.classId });
  const className = getTitle(classPage, "반이름");
  const classRosterIds = getRelationIds(classPage, "소속학생");
  const studentIds = Array.from(new Set([...classRosterIds, ...(input.extraStudentIds ?? [])]));

  const progressPage = await notion.pages.create({
    parent: { data_source_id: DB.CLASS_PROGRESS } as any,
    properties: {
      제목: { title: [{ text: { content: `${input.date} ${className}${input.period ? ` ${input.period}` : ""} 진도` } }] },
      반: { relation: [{ id: input.classId }] },
      날짜: { date: { start: input.date } },
      수업과목: { multi_select: input.subjects.map((name) => ({ name })) },
      진도내용: { rich_text: [{ text: { content: input.progress } }] },
      과제내용: { rich_text: [{ text: { content: input.homework } }] },
      다음시간테스트: { rich_text: [{ text: { content: input.nextAssignment } }] },
      전달사항: { rich_text: [{ text: { content: input.notice } }] },
      ...(input.period ? { 교시: { select: { name: input.period } } } : {}),
    } as any,
  });

  const dailyRecordIds: string[] = [];
  const briefingIds: string[] = [];
  for (const studentId of studentIds) {
    const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
    const studentName = getTitle(studentPage, "이름");
    const flags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };

    const daily = await notion.pages.create({
      parent: { data_source_id: DB.DAILY_RECORD } as any,
      properties: {
        제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
        학생: { relation: [{ id: studentId }] },
        반: { relation: [{ id: input.classId }] },
        날짜: { date: { start: input.date } },
        진도내용: { rich_text: [{ text: { content: input.progress } }] },
        출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
        과제여부: { checkbox: !flags.homeworkIncomplete },
        단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
        반별진도원본: { relation: [{ id: progressPage.id }] },
        비고: { rich_text: [{ text: { content: flags.individualNotice ?? "" } }] },
        성취사항: { rich_text: [{ text: { content: serializeAchievementScores(flags.scores ?? []) } }] },
      } as any,
    });
    dailyRecordIds.push(daily.id);
    await dualWriteEntity("DAILY_RECORD", daily);

    const briefingText =
      input.briefingTexts?.[studentId] ??
      formatBriefingText({
        date: input.date,
        subjects: input.subjects,
        className,
        studentName,
        progress: input.progress,
        homework: input.homework,
        nextAssignment: input.nextAssignment,
        notice: input.notice,
        vocabFail: flags.vocabFail,
        homeworkIncomplete: flags.homeworkIncomplete,
        absent: flags.absent,
        individualNotice: flags.individualNotice,
        scores: (flags.scores ?? []).map((s) => ({ type: s.type, raw: achievementScoreToRaw(s) })),
      });
    const briefing = await notion.pages.create({
      parent: { data_source_id: DB.BRIEFING } as any,
      properties: {
        제목: { title: [{ text: { content: `${studentName} 데일리브리핑 ${input.date}` } }] },
        학생: { relation: [{ id: studentId }] },
        날짜: { date: { start: input.date } },
        브리핑유형: { select: { name: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항" } },
        브리핑내용: { rich_text: [{ text: { content: briefingText } }] },
      } as any,
    });
    briefingIds.push(briefing.id);
    await dualWriteEntity("BRIEFING", briefing);

    if (input.reviewDays && input.reviewDays > 0) {
      const reviewTask = await notion.pages.create({
        parent: { data_source_id: DB.TODO } as any,
        properties: {
          제목: { title: [{ text: { content: `복습 - ${studentName}` } }] },
          유형: { select: { name: "복습" } },
          관련학생: { relation: [{ id: studentId }] },
          관련반: { relation: [{ id: input.classId }] },
          예정일: { date: { start: addDaysToDate(input.date, input.reviewDays) } },
          메모: { rich_text: [{ text: { content: input.progress } }] },
          완료여부: { checkbox: false },
          우선순위: { select: { name: "보통" } },
        } as any,
      });
      await dualWriteEntity("TODO", reviewTask);
    }
  }

  const finalProgressPage = await notion.pages.update({
    page_id: progressPage.id,
    properties: {
      학생기록생성됨: { checkbox: true },
      생성된학생기록: { relation: dailyRecordIds.map((id) => ({ id })) },
    } as any,
  });
  await dualWriteEntity("CLASS_PROGRESS", finalProgressPage);

  return {
    progressPageId: progressPage.id,
    studentCount: dailyRecordIds.length,
    briefingCount: briefingIds.length,
  };
}

// Looks up an already-saved 오늘 수업 기록 for a class+date so the input
// form can load it back in for editing instead of only ever creating new
// (and duplicate) records for a class that's already been logged that day.
// period가 있으면 그 교시 기록만, 없으면(교시를 나누지 않는 반) 교시가
// 비어있는 기록만 찾는다 — 그래야 1교시/2교시로 나뉜 반의 기록이 서로
// 섞이지 않는다.
// class_progress raw row(id/notion_id 포함) → getClassProgressForEdit이
// 돌려주는 표준 shape. daily_records는 class_progress 쪽에 native FK가
// 없어(tasks.parent_task_id처럼 나중에 추가된 것과 달리 원래 스키마부터
// 없었음) class_progress_notion_ids(dual-id 배열, Notion "반별진도원본"
// relation 미러) 안에 이 progress row의 현재 dual-id(id 또는 notion_id)가
// 들어있는지로 찾는다 — notion_id가 미러 이후에 채워질 수 있으므로 둘 다
// OR로 확인해야 생성 직후/미러 이후 어느 시점에 조회해도 안전하다.
// deleteDailyRecordEntry(원장이 학생 1명 일일기록 삭제)가 archive(soft
// delete)로 지우므로, 여기서도 그 규약(source_payload.archived) 그대로
// 걸러야 지운 학생 기록이 진도 수정 화면에 다시 나타나지 않는다.
function pgNotArchived(row: Record<string, unknown>): boolean {
  return (row.source_payload as { archived?: boolean } | null)?.archived !== true;
}

async function pgFindDailyRecordsForProgress(row: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const pgId = row.id as string;
  const notionId = row.notion_id as string | null;
  const clauses = [`class_progress_notion_ids.cs.{${encodeURIComponent(pgId)}}`];
  if (notionId) clauses.push(`class_progress_notion_ids.cs.{${encodeURIComponent(notionId)}}`);
  const rows = await pgQueryRaw("DAILY_RECORD", `or=(${clauses.join(",")})`);
  return rows.filter(pgNotArchived);
}

async function getClassProgressForEditByRow(row: Record<string, unknown>) {
  const pgId = row.id as string;
  const notionId = row.notion_id as string | null;
  const progressDisplayId = notionId ?? pgId;
  const dailyRows = await pgFindDailyRecordsForProgress(row);

  const studentIds: string[] = [];
  const perStudent: Record<
    string,
    { absent: boolean; late: boolean; vocabFail: boolean; homeworkIncomplete: boolean; individualNotice: string; scores: AchievementScore[] }
  > = {};
  for (const dp of dailyRows) {
    const studentId = (dp.student_notion_ids as string[] | null)?.[0];
    if (!studentId) continue;
    studentIds.push(studentId);
    perStudent[studentId] = {
      absent: dp.attendance === "결석",
      late: dp.attendance === "지각",
      vocabFail: dp.vocab_result === "재시험",
      homeworkIncomplete: !dp.homework_done,
      individualNotice: (dp.note as string) ?? "",
      scores: parseAchievementScores((dp.achievement as string) ?? ""),
    };
  }

  return {
    progressId: progressDisplayId,
    period: (row.period as string | null) ?? null,
    subjects: (row.subjects as string[]) ?? [],
    progress: (row.progress_content as string) ?? "",
    homework: (row.homework_content as string) ?? "",
    nextAssignment: (row.next_test as string) ?? "",
    notice: (row.notice as string) ?? "",
    studentIds,
    perStudent,
  };
}

export async function getClassProgressForEdit(classId: string, date: string, period?: string) {
  if (getDbProvider() === "postgres") {
    const classPgId = await pgResolveRelationId("CLASS", classId);
    if (!classPgId) return null;
    const periodFilter = period ? `period=eq.${encodeURIComponent(period)}` : `period=is.null`;
    const rows = await pgQueryRaw("CLASS_PROGRESS", `class_id=eq.${classPgId}&record_date=eq.${date}&${periodFilter}`);
    const row = rows[0];
    if (!row) return null;
    return getClassProgressForEditByRow(row as Record<string, unknown>);
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.CLASS_PROGRESS,
    filter: {
      and: [
        { property: "반", relation: { contains: classId } },
        { property: "날짜", date: { equals: date } },
        period ? { property: "교시", select: { equals: period } } : { property: "교시", select: { is_empty: true } },
      ],
    },
    page_size: 1,
  });
  const page = res.results[0] as any;
  if (!page) return null;

  const dailyRecords = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: { property: "반별진도원본", relation: { contains: page.id } },
  });

  const studentIds: string[] = [];
  const perStudent: Record<
    string,
    {
      absent: boolean;
      late: boolean;
      vocabFail: boolean;
      homeworkIncomplete: boolean;
      individualNotice: string;
      scores: AchievementScore[];
    }
  > = {};
  for (const dp of dailyRecords as any[]) {
    const studentId = getRelationIds(dp, "학생")[0];
    if (!studentId) continue;
    studentIds.push(studentId);
    perStudent[studentId] = {
      absent: getSelect(dp, "출결") === "결석",
      late: getSelect(dp, "출결") === "지각",
      vocabFail: getSelect(dp, "단어테스트결과") === "재시험",
      homeworkIncomplete: !getCheckbox(dp, "과제여부"),
      // DB④학생별일일기록의 기존 "비고" 필드를 그대로 재사용 — 새 Notion
      // 속성을 만들지 않고 학생별 개별 안내사항을 저장한다.
      individualNotice: getRichText(dp, "비고"),
      // 마찬가지로 기존 "성취사항" 필드를 재사용해 그날 테스트/과제
      // 항목별 점수(항목명: 맞은수/전체수)를 저장·복원한다.
      scores: parseAchievementScores(getRichText(dp, "성취사항")),
    };
  }

  return {
    progressId: page.id,
    period: getSelect(page, "교시"),
    subjects: getMultiSelect(page, "수업과목"),
    progress: getRichText(page, "진도내용"),
    homework: getRichText(page, "과제내용"),
    nextAssignment: getRichText(page, "다음시간테스트"),
    notice: getRichText(page, "전달사항"),
    studentIds,
    perStudent,
  };
}

// EXAM AI 자연어 "반 진도/과제" 입력(runUnifiedNlInput class_progress) 전용.
// 반 단위 class_progress 한 행만 쓴다 — createClassProgress처럼 학생별
// 일일기록/브리핑을 만들지 않는다(자연어 한 줄로는 출결·단어·과제 여부를 알 수
// 없어 전원 "출석"으로 복제하면 오히려 틀린 기록이 된다). 날짜+반+교시가 한 행.
//
// 같은 행에 다시 입력하면 기본은 APPEND(줄 추가)다 — 기존 진도/과제를 절대 자동으로
// 지우지 않는다. 이미 있는 내용을 또 입력하면 중복 추가하지 않는다. 사용자가
// 명시적으로 수정/교체(replace) 또는 삭제(delete)를 지시했을 때만 기존 내용을 바꾼다.
// 변경 이력은 class_progress.source_payload.examAiLog에 누적한다(새 컬럼 없음).
// 이후 강사가 수업기록 화면에서 같은 반/날짜/교시를 열면 이 행이 불러와지고, 저장
// 시 updateClassProgress가 빠진 학생 기록/브리핑을 그때 만든다.
export type ProgressEditMode = "append" | "replace" | "delete";
export type LineChange = "added" | "duplicate" | "replaced" | "deleted" | "notfound" | "none";

const normLine = (v: string) => v.replace(/\s+/g, "").toLowerCase();

// 순수 함수(테스트 대상): 기존 텍스트(줄 단위)에 새 내용을 mode대로 반영한다.
export function mergeProgressText(existing: string, incoming: string, mode: ProgressEditMode): { value: string; change: LineChange } {
  const cur = (existing ?? "").trim();
  const inc = (incoming ?? "").trim();
  if (!inc) return { value: cur, change: "none" };
  const lines = cur.split("\n").map((l) => l.trim()).filter(Boolean);
  if (mode === "replace") return { value: inc, change: normLine(cur) === normLine(inc) ? "duplicate" : "replaced" };
  if (mode === "delete") {
    const target = normLine(inc);
    const kept = lines.filter((l) => {
      const n = normLine(l);
      return !(n === target || n.includes(target) || target.includes(n));
    });
    return kept.length === lines.length ? { value: cur, change: "notfound" } : { value: kept.join("\n"), change: "deleted" };
  }
  const target = normLine(inc);
  if (lines.some((l) => normLine(l) === target) || normLine(cur).includes(target)) return { value: cur, change: "duplicate" };
  return { value: cur ? `${cur}\n${inc}` : inc, change: "added" };
}

export async function saveClassProgressFromText(input: {
  classId: string;
  date: string;
  progress: string;
  homework: string;
  // "1교시" 등 — 수업기록 화면(InputClient)과 같은 값. 없으면 "교시 구분 없음" 행.
  // 날짜+반+교시가 한 단위라, 교시가 다르면 같은 날 같은 반이어도 별개 행이다.
  period?: string | null;
  mode?: ProgressEditMode;
  enteredBy?: string;
  rawText?: string;
}): Promise<{
  mode: "created" | "updated" | "unchanged";
  className: string;
  progress: string;
  homework: string;
  progressChange: LineChange;
  homeworkChange: LineChange;
}> {
  if (getDbProvider() !== "postgres") throw new Error("반 진도 자연어 입력은 Postgres 모드에서만 지원합니다.");
  const mode = input.mode ?? "append";
  const classes = await listClasses();
  const cls = classes.find((c) => c.id === input.classId);
  if (!cls) throw new Error("반을 찾을 수 없습니다.");
  const classPgId = await pgResolveRelationId("CLASS", input.classId);
  const progress = input.progress.trim();
  const homework = input.homework.trim();
  const className = stripClassSuffix(cls.name);
  const nowIso = new Date().toISOString();

  const existing = classPgId
    ? (
        await pgQueryRaw(
          "CLASS_PROGRESS",
          `class_id=eq.${classPgId}&record_date=eq.${input.date}&${input.period ? `period=eq.${encodeURIComponent(input.period)}` : "period=is.null"}`
        )
      ).filter(pgNotArchived)[0]
    : undefined;

  if (existing) {
    const beforeProgress = (existing.progress_content as string) ?? "";
    const beforeHomework = (existing.homework_content as string) ?? "";
    const p = mergeProgressText(beforeProgress, progress, mode);
    const h = mergeProgressText(beforeHomework, homework, mode);
    if (mode === "delete" && p.change !== "deleted" && h.change !== "deleted") {
      throw new Error("삭제할 내용을 기존 기록에서 찾지 못했습니다.");
    }
    const patch: Record<string, unknown> = {};
    if (p.value !== beforeProgress.trim()) patch.progress_content = p.value;
    if (h.value !== beforeHomework.trim()) patch.homework_content = h.value;
    if (Object.keys(patch).length === 0) {
      return { mode: "unchanged", className, progress: p.value, homework: h.value, progressChange: p.change, homeworkChange: h.change };
    }
    const payload = ((existing.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
    const log = Array.isArray(payload.examAiLog) ? (payload.examAiLog as unknown[]) : [];
    patch.source_payload = {
      ...payload,
      examAiLog: [
        ...log,
        {
          at: nowIso,
          by: input.enteredBy ?? "",
          mode,
          operation: mode === "append" ? "add" : mode === "replace" ? "modify" : "delete",
          raw: input.rawText ?? "",
          progress: { before: beforeProgress, after: p.value, change: p.change },
          homework: { before: beforeHomework, after: h.value, change: h.change },
        },
      ].slice(-50),
    };
    await pgPatchById("CLASS_PROGRESS", existing.id as string, patch);
    // 학생 기록이 이미 만들어진 날이면 그 기록들의 진도 칸도 합쳐진 전체 진도로 맞춘다.
    if (patch.progress_content !== undefined) {
      const dailyRows = await pgFindDailyRecordsForProgress(existing);
      await Promise.all(dailyRows.map((d) => pgPatchById("DAILY_RECORD", d.id as string, { progress_content: p.value })));
    }
    return { mode: "updated", className, progress: p.value, homework: h.value, progressChange: p.change, homeworkChange: h.change };
  }

  if (mode === "delete") throw new Error("삭제할 기존 수업 기록이 없습니다.");
  await pgInsertRow("CLASS_PROGRESS", {
    title: `${input.date} ${cls.name}${input.period ? ` ${input.period}` : ""} 진도`,
    class_id: classPgId,
    class_notion_ids: [input.classId],
    record_date: input.date,
    subjects: [],
    progress_content: progress,
    homework_content: homework,
    next_test: "",
    notice: "",
    period: input.period || null,
    student_records_created: false,
    source_payload: {
      origin: "exam_ai",
      examAiLog: [
        { at: nowIso, by: input.enteredBy ?? "", mode: "create", operation: "add", raw: input.rawText ?? "", progress: { before: "", after: progress }, homework: { before: "", after: homework } },
      ],
    },
  });
  return {
    mode: "created",
    className,
    progress,
    homework,
    progressChange: progress ? "added" : "none",
    homeworkChange: homework ? "added" : "none",
  };
}

// ---------------------------------------------------------------------------
// EXAM AI 학생별 학습 기록(student_learning_records, 006 migration). daily_records/
// exam_scores와 별개 저장소라 기존 출결·과제·단어 통계를 오염시키지 않는다.
// Postgres 전용(Notion 미러 없음).
// ---------------------------------------------------------------------------
export type LearningRecordType =
  | "assessment"
  | "vocab"
  | "homework"
  | "memorization"
  | "retest"
  | "attitude"
  | "makeup"
  | "followup"
  | "memo";

export type NewLearningRecord = {
  studentId: string;
  classId: string | null;
  date: string;
  period: string | null;
  recordType: LearningRecordType;
  assessmentName?: string | null;
  score?: number | null;
  maxScore?: number | null;
  passed?: boolean | null;
  retestRequired?: boolean | null;
  completed?: boolean | null;
  note?: string | null;
  followUp?: string | null;
  enteredBy?: string;
  rawText?: string;
  inputHash: string;
  interpretation?: Record<string, unknown>;
};

// 같은 입력 재전송이면 기존 행을 돌려주고(duplicate) 새로 만들지 않는다.
export async function saveStudentLearningRecord(
  input: NewLearningRecord
): Promise<{ status: "created" | "duplicate"; id: string; taskId: string | null }> {
  if (getDbProvider() !== "postgres") throw new Error("학생 학습 기록은 Postgres 모드에서만 지원합니다.");
  const dup = await pgFindByExactColumn("STUDENT_LEARNING_RECORD", "input_hash", input.inputHash);
  if (dup) return { status: "duplicate", id: dup.id as string, taskId: (dup.task_id as string | null) ?? null };

  const [studentPgId, classPgId] = await Promise.all([
    pgResolveRelationId("STUDENT", input.studentId),
    input.classId ? pgResolveRelationId("CLASS", input.classId) : Promise.resolve(null),
  ]);
  if (!studentPgId) throw new Error("학생을 찾을 수 없습니다.");
  let classProgressId: string | null = null;
  if (classPgId) {
    const rows = await pgQueryRaw(
      "CLASS_PROGRESS",
      `class_id=eq.${classPgId}&record_date=eq.${input.date}&${input.period ? `period=eq.${encodeURIComponent(input.period)}` : "period=is.null"}`
    );
    classProgressId = (rows.filter(pgNotArchived)[0]?.id as string | undefined) ?? null;
  }
  try {
    const row = await pgInsertRow("STUDENT_LEARNING_RECORD", {
      student_id: studentPgId,
      student_notion_ids: [input.studentId],
      class_id: classPgId,
      class_notion_ids: input.classId ? [input.classId] : [],
      class_progress_id: classProgressId,
      record_date: input.date,
      period: input.period,
      record_type: input.recordType,
      assessment_name: input.assessmentName ?? null,
      score: input.score ?? null,
      max_score: input.maxScore ?? null,
      passed: input.passed ?? null,
      retest_required: input.retestRequired ?? null,
      completed: input.completed ?? null,
      note: input.note ?? null,
      follow_up: input.followUp ?? null,
      entered_by: input.enteredBy ?? null,
      raw_text: input.rawText ?? null,
      input_hash: input.inputHash,
      source_payload: { origin: "exam_ai", interpretation: input.interpretation ?? {} },
    });
    return { status: "created", id: row.id, taskId: null };
  } catch (err) {
    // 동시 재전송으로 유니크 인덱스(branch_id,input_hash)에 걸린 경우 — 먼저 들어간 행을 돌려준다.
    const again = await pgFindByExactColumn("STUDENT_LEARNING_RECORD", "input_hash", input.inputHash).catch(() => null);
    if (again) return { status: "duplicate", id: again.id as string, taskId: (again.task_id as string | null) ?? null };
    throw err;
  }
}

// 학생 기록 ↔ 후속 업무 양방향 연결: 기록.task_id = 업무 pg id(업무 쪽은
// createTasks가 workflow.sourceRecordId로 이미 기록).
export async function linkLearningRecordTask(recordId: string, taskPgId: string): Promise<void> {
  await pgPatchById("STUDENT_LEARNING_RECORD", recordId, { task_id: taskPgId });
}

// 조회용(향후 "김민수 최근 기록", "이번 주 88점 미만" 등). 필터는 전부 인덱스 컬럼.
export async function listStudentLearningRecords(filter: {
  studentId?: string;
  classId?: string;
  from?: string;
  to?: string;
  recordType?: LearningRecordType;
}): Promise<Record<string, unknown>[]> {
  if (getDbProvider() !== "postgres") return [];
  const parts: string[] = [];
  if (filter.studentId) parts.push(`student_notion_ids=cs.{${encodeURIComponent(filter.studentId)}}`);
  if (filter.classId) parts.push(`class_notion_ids=cs.{${encodeURIComponent(filter.classId)}}`);
  if (filter.from) parts.push(`record_date=gte.${filter.from}`);
  if (filter.to) parts.push(`record_date=lte.${filter.to}`);
  if (filter.recordType) parts.push(`record_type=eq.${filter.recordType}`);
  const rows = await pgQueryRaw("STUDENT_LEARNING_RECORD", parts.join("&") || "id=not.is.null");
  return rows.filter(isActiveLearningRecord).sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

// ---------------------------------------------------------------------------
// EXAM AI 자연어 정정(수정/취소) — 새 컬럼 없이 기존 source_payload로 감사 추적.
//  - 학생 기록 취소는 물리 삭제가 아니라 soft cancel: source_payload.cancelled =
//    {at, by, raw, inputHash} + input_hash=null(같은 문장을 다시 입력하면 정상 기록되게).
//    조회/중복판정/정정 후보에서 전부 제외한다.
//  - 수정은 source_payload.edits[]에 {at, by, raw, op, before, after}를 쌓고,
//    원래 작성자(entered_by)는 바꾸지 않는다. 수행자(by)는 항상 로그인 세션 사용자.
// ---------------------------------------------------------------------------
export function isActiveLearningRecord(row: Record<string, unknown>): boolean {
  return !(row.source_payload as { cancelled?: unknown } | null)?.cancelled;
}

export type EditAudit = { by: string; raw: string };

// 최근(sinceIso 이후 생성) 활성 학생 기록 — 정정 후보 탐색용.
export async function listRecentLearningRecords(sinceIso: string): Promise<Record<string, unknown>[]> {
  if (getDbProvider() !== "postgres") return [];
  const rows = await pgQueryRaw("STUDENT_LEARNING_RECORD", `created_at=gte.${encodeURIComponent(sinceIso)}`);
  return rows.filter(isActiveLearningRecord).sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

async function getLearningRecordRow(id: string): Promise<Record<string, unknown>> {
  const rows = await pgQueryRaw("STUDENT_LEARNING_RECORD", `id=eq.${encodeURIComponent(id)}`);
  const row = rows[0];
  if (!row || !isActiveLearningRecord(row)) throw new Error("수정할 기록을 찾지 못했습니다(이미 취소됐을 수 있습니다).");
  return row;
}

const LEARNING_EDITABLE = ["score", "max_score", "passed", "retest_required", "completed", "student_id", "student_notion_ids", "period", "class_progress_id"] as const;

export async function updateLearningRecord(
  id: string,
  patch: Partial<Record<(typeof LEARNING_EDITABLE)[number], unknown>>,
  audit: EditAudit
): Promise<{ before: Record<string, unknown>; after: Record<string, unknown> }> {
  const row = await getLearningRecordRow(id);
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const k of Object.keys(patch) as (typeof LEARNING_EDITABLE)[number][]) {
    if (!LEARNING_EDITABLE.includes(k)) continue;
    before[k] = row[k] ?? null;
    after[k] = patch[k] ?? null;
  }
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const edits = Array.isArray(payload.edits) ? (payload.edits as unknown[]) : [];
  await pgPatchById("STUDENT_LEARNING_RECORD", id, {
    ...after,
    updated_at: new Date().toISOString(),
    source_payload: { ...payload, edits: [...edits, { at: new Date().toISOString(), by: audit.by, raw: audit.raw, op: "modify", before, after }] },
  });
  return { before, after };
}

export async function cancelLearningRecord(id: string, audit: EditAudit): Promise<Record<string, unknown>> {
  const row = await getLearningRecordRow(id);
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const edits = Array.isArray(payload.edits) ? (payload.edits as unknown[]) : [];
  const at = new Date().toISOString();
  await pgPatchById("STUDENT_LEARNING_RECORD", id, {
    input_hash: null,
    updated_at: at,
    source_payload: {
      ...payload,
      cancelled: { at, by: audit.by, raw: audit.raw, inputHash: row.input_hash ?? null },
      edits: [...edits, { at, by: audit.by, raw: audit.raw, op: "cancel" }],
    },
  });
  return row;
}

// 활성(취소 안 된) 학생 기록 한 건 — 정정 대상 재확인용. 없거나 취소됐으면 null.
export async function getActiveLearningRecord(id: string): Promise<Record<string, unknown> | null> {
  if (getDbProvider() !== "postgres") return null;
  const rows = await pgQueryRaw("STUDENT_LEARNING_RECORD", `id=eq.${encodeURIComponent(id)}`);
  const row = rows[0];
  return row && isActiveLearningRecord(row) ? row : null;
}

export async function getClassProgressRowById(id: string): Promise<Record<string, unknown> | null> {
  if (getDbProvider() !== "postgres") return null;
  const rows = await pgQueryRaw("CLASS_PROGRESS", `id=eq.${encodeURIComponent(id)}`);
  return rows.filter(pgNotArchived)[0] ?? null;
}

// EXAM AI 입력 이력 조회(읽기 전용 — GET만). 기간 [fromIso, toIso) 안에 생긴/바뀐
// 학생 기록·반 진도·업무 원본 행을 돌려주고, 누가/언제 입력했는지 판단과 표시는
// 호출부(lib/nl-input.ts)가 기존 메타데이터(entered_by, examAiLog, workflow.createdBy)로 한다.
export async function listExamAiHistoryRows(fromIso: string, toIso: string): Promise<{
  records: Record<string, unknown>[];
  progress: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
}> {
  if (getDbProvider() !== "postgres") return { records: [], progress: [], tasks: [] };
  const range = (col: string) => `${col}=gte.${encodeURIComponent(fromIso)}&${col}=lt.${encodeURIComponent(toIso)}`;
  const [records, progress, tasks] = await Promise.all([
    pgQueryRaw("STUDENT_LEARNING_RECORD", range("created_at")),
    pgQueryRaw("CLASS_PROGRESS", `updated_at=gte.${encodeURIComponent(fromIso)}`),
    pgQueryRaw("TODO", range("created_at")),
  ]);
  return {
    records: records.filter(isActiveLearningRecord),
    progress: progress.filter(pgNotArchived),
    tasks: tasks.filter(pgNotArchived).filter((t) => TASK_TYPE_LABEL_LIST.includes(t.type as string)),
  };
}

// 학생 기록에 연결된 업무(task_id = tasks.id). 상태 판단용 최소 정보.
export async function getLinkedTask(taskPgId: string | null | undefined): Promise<{
  id: string;
  typeLabel: string;
  done: boolean;
  started: boolean;
  outcome: string;
} | null> {
  if (!taskPgId || getDbProvider() !== "postgres") return null;
  const row = await pgGetByNotionId("TODO", taskPgId);
  if (!row || !pgNotArchived(row)) return null;
  const wf = ((row.source_payload as Record<string, unknown> | null)?.workflow ?? {}) as TaskWorkflow;
  return { id: row.id as string, typeLabel: (row.type as string) ?? "", done: !!row.complete, started: !!wf.startedAt, outcome: (row.outcome as string) ?? "" };
}

// 근거가 된 학생 기록이 취소/정정돼 더 이상 필요 없는 업무를 "취소"로 닫는다. 업무 시스템에
// 별도 취소 상태가 없으므로 complete=true + outcome "취소"(검토함 대상 아님, NORMAL) +
// workflow에 취소 이력을 남긴다.
export async function cancelTaskForRecord(taskPgId: string, audit: EditAudit & { reason: string }): Promise<void> {
  const row = await pgGetByNotionId("TODO", taskPgId);
  if (!row) throw new Error("연결된 업무를 찾지 못했습니다.");
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const wf = (payload.workflow as TaskWorkflow | undefined) ?? {};
  const at = new Date().toISOString();
  await pgPatchById("TODO", row.id as string, {
    complete: true,
    outcome: "취소",
    source_payload: { ...payload, workflow: { ...wf, completedAt: at, cancelledAt: at, cancelledBy: audit.by, cancelReason: `${audit.reason} — ${audit.raw}` } },
  });
  if (row.notion_id) {
    const notionId = row.notion_id as string;
    fireAndForget("notion:cancelTaskForRecord", () =>
      notion.pages.update({ page_id: notionId, properties: { 완료여부: { checkbox: true }, 결과값: { rich_text: [{ text: { content: "취소" } }] } } as any })
    );
  }
}

// 학생 정정("민수가 아니라 민지") 시 아직 끝나지 않은 연결 업무의 학생도 맞춘다.
export async function retargetTaskStudent(taskPgId: string, studentId: string, studentName: string, typeLabel: string): Promise<void> {
  await pgPatchById("TODO", taskPgId, { student_notion_ids: [studentId], title: `${typeLabel} - ${studentName}` });
}

// class_progress 정정 후보: 반·날짜·교시 행 하나, 또는 이 사용자가 최근(sinceIso 이후)
// EXAM AI로 건드린 행들(최근 순).
export async function findClassProgressRow(classId: string, date: string, period: string | null): Promise<Record<string, unknown> | null> {
  const classPgId = await pgResolveRelationId("CLASS", classId);
  if (!classPgId) return null;
  const rows = await pgQueryRaw(
    "CLASS_PROGRESS",
    `class_id=eq.${classPgId}&record_date=eq.${date}&${period ? `period=eq.${encodeURIComponent(period)}` : "period=is.null"}`
  );
  return rows.filter(pgNotArchived)[0] ?? null;
}

export async function listRecentClassProgressByUser(staffName: string, sinceIso: string): Promise<{ row: Record<string, unknown>; lastAt: string }[]> {
  if (getDbProvider() !== "postgres" || !staffName) return [];
  const rows = await pgQueryRaw("CLASS_PROGRESS", `updated_at=gte.${encodeURIComponent(sinceIso)}`);
  const out: { row: Record<string, unknown>; lastAt: string }[] = [];
  for (const row of rows.filter(pgNotArchived)) {
    const log = ((row.source_payload as { examAiLog?: { at?: string; by?: string }[] } | null)?.examAiLog ?? []).filter((e) => e.by === staffName && (e.at ?? "") >= sinceIso);
    if (log.length > 0) out.push({ row, lastAt: log[log.length - 1].at ?? "" });
  }
  return out.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

// class_progress 정정 적용(진도/과제 텍스트를 통째로 새 값으로, 또는 교시 이동) + 감사 로그.
export async function correctClassProgressRow(
  rowId: string,
  next: { progress?: string; homework?: string; period?: string | null },
  audit: EditAudit & { operation: "modify" | "delete" }
): Promise<void> {
  const rows = await pgQueryRaw("CLASS_PROGRESS", `id=eq.${encodeURIComponent(rowId)}`);
  const row = rows[0];
  if (!row) throw new Error("수정할 수업 기록을 찾지 못했습니다.");
  const beforeProgress = (row.progress_content as string) ?? "";
  const beforeHomework = (row.homework_content as string) ?? "";
  const patch: Record<string, unknown> = {};
  if (next.progress !== undefined) patch.progress_content = next.progress;
  if (next.homework !== undefined) patch.homework_content = next.homework;
  if (next.period !== undefined) patch.period = next.period;
  const payload = ((row.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const log = Array.isArray(payload.examAiLog) ? (payload.examAiLog as unknown[]) : [];
  patch.source_payload = {
    ...payload,
    examAiLog: [
      ...log,
      {
        at: new Date().toISOString(),
        by: audit.by,
        mode: audit.operation === "delete" ? "delete" : "replace",
        operation: audit.operation,
        raw: audit.raw,
        progress: { before: beforeProgress, after: next.progress ?? beforeProgress },
        homework: { before: beforeHomework, after: next.homework ?? beforeHomework },
        ...(next.period !== undefined ? { period: { before: row.period ?? null, after: next.period } } : {}),
      },
    ].slice(-50),
  };
  await pgPatchById("CLASS_PROGRESS", rowId, patch);
  if (next.progress !== undefined && next.progress !== beforeProgress) {
    const dailyRows = await pgFindDailyRecordsForProgress(row);
    await Promise.all(dailyRows.map((d) => pgPatchById("DAILY_RECORD", d.id as string, { progress_content: next.progress })));
  }
}

// 그 반·그 날짜에 이미 저장된 교시 목록("1교시" 등) — EXAM AI 반 진도 입력이
// 교시 없이 들어왔을 때, 수업기록 화면에서 이미 교시별로 기록된 날이면 되묻기 위해.
export async function listClassProgressPeriods(classId: string, date: string): Promise<string[]> {
  if (getDbProvider() !== "postgres") return [];
  const classPgId = await pgResolveRelationId("CLASS", classId);
  if (!classPgId) return [];
  const rows = (await pgQueryRaw("CLASS_PROGRESS", `class_id=eq.${classPgId}&record_date=eq.${date}&period=not.is.null`)).filter(pgNotArchived);
  return Array.from(new Set(rows.map((r) => r.period as string).filter(Boolean)));
}

// 그 반·그 날짜의 교시별 저장 기록(진도/과제 등) — 수업기록 화면에서 교시
// 기록여부를 보여주고, 마지막 교시 브리핑에 앞 교시 내용을 통합하기 위해.
export async function listClassProgressPeriodRecords(
  classId: string,
  date: string
): Promise<{ period: string; subjects: string[]; progress: string; homework: string; nextAssignment: string; notice: string }[]> {
  if (getDbProvider() !== "postgres") return [];
  const classPgId = await pgResolveRelationId("CLASS", classId);
  if (!classPgId) return [];
  const rows = (await pgQueryRaw("CLASS_PROGRESS", `class_id=eq.${classPgId}&record_date=eq.${date}&period=not.is.null`)).filter(pgNotArchived);
  return rows
    .map((r) => ({
      period: (r.period as string) ?? "",
      subjects: (r.subjects as string[] | null) ?? [],
      progress: (r.progress_content as string) ?? "",
      homework: (r.homework_content as string) ?? "",
      nextAssignment: (r.next_test as string) ?? "",
      notice: (r.notice as string) ?? "",
    }))
    .filter((r) => r.period)
    .sort((a, b) => a.period.localeCompare(b.period));
}

// 날짜별 반 기록여부 — 수업기록 화면의 반 선택 목록에 "이미 기록됨(1·2교시)"을
// 바로 보여주기 위해. classId → 저장된 교시 목록(교시 구분 없는 기록은 "").
export async function listClassRecordStatusByDate(date: string): Promise<Record<string, string[]>> {
  if (getDbProvider() !== "postgres") return {};
  const rows = (await pgQueryRaw("CLASS_PROGRESS", `record_date=eq.${date}`)).filter(pgNotArchived);
  const map: Record<string, string[]> = {};
  for (const r of rows) {
    const classId = (r.class_notion_ids as string[] | undefined)?.[0];
    if (!classId) continue;
    const list = (map[classId] ??= []);
    const period = (r.period as string | null) ?? "";
    if (!list.includes(period)) list.push(period);
  }
  for (const list of Object.values(map)) list.sort();
  return map;
}

// 수업기록 PATCH 권한 판단용 — 학생별 기록이 아직 하나도 없는 진도 행(EXAM AI로
// 반 진도만 먼저 넣어둔 경우)은 덮어쓸 확정 출결이 없으므로 강사/조교도 이어서
// 완성할 수 있게 한다. 판단이 안 되면(Notion 모드/조회 실패) 기존처럼 막는다.
export async function classProgressHasStudentRecords(progressId: string): Promise<boolean> {
  if (getDbProvider() !== "postgres") return true;
  const row = await pgGetByNotionId("CLASS_PROGRESS", progressId);
  if (!row) return true;
  if (row.student_records_created) return true;
  return (await pgFindDailyRecordsForProgress(row)).length > 0;
}

// 이미 저장된 수업 기록에 학생별 테스트/과제 점수(성취사항)만 덧붙여
// 저장한다 — 출결/과제여부/단어테스트결과/진도내용처럼 실수로 덮어쓰면
// 사고가 나는 필드는 전혀 건드리지 않으므로, updateClassProgress와 달리
// 원장/행정이 아닌 강사도 안전하게 호출할 수 있다(그 필드들에 대한
// "이미 저장된 기록은 원장/행정만 수정" 원칙은 그대로 유지된다 — 점수만
// 예외).
export async function saveClassRecordScores(
  progressId: string,
  scores: Record<string, AchievementScore[]>
): Promise<{ updated: number }> {
  if (getDbProvider() === "postgres") {
    const progressRow = await pgGetByNotionId("CLASS_PROGRESS", progressId);
    if (!progressRow) return { updated: 0 };
    const dailyRows = await pgFindDailyRecordsForProgress(progressRow);
    let updated = 0;
    await Promise.all(
      dailyRows.map(async (dp) => {
        const studentId = (dp.student_notion_ids as string[] | null)?.[0];
        if (!studentId || !(studentId in scores)) return;
        await pgPatchById("DAILY_RECORD", dp.id as string, { achievement: serializeAchievementScores(scores[studentId]) });
        updated++;
        const notionId = dp.notion_id as string | null;
        if (notionId) {
          fireAndForget("notion:saveClassRecordScores", async () => {
            const updatedDaily = await notion.pages.update({
              page_id: notionId,
              properties: { 성취사항: { rich_text: [{ text: { content: serializeAchievementScores(scores[studentId]) } }] } } as any,
            });
            void updatedDaily;
          });
        }
      })
    );
    return { updated };
  }
  const dailyRecords = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: { property: "반별진도원본", relation: { contains: progressId } },
  });
  let updated = 0;
  await Promise.all(
    (dailyRecords as any[]).map(async (dp) => {
      const studentId = getRelationIds(dp, "학생")[0];
      if (!studentId || !(studentId in scores)) return;
      const updatedDaily = await notion.pages.update({
        page_id: dp.id,
        properties: {
          성취사항: { rich_text: [{ text: { content: serializeAchievementScores(scores[studentId]) } }] },
        } as any,
      });
      await dualWriteEntity("DAILY_RECORD", updatedDaily);
      updated++;
    })
  );
  return { updated };
}

// 날짜 범위 안에서 "이 날 수업이 있었어야 할 반인데 진도/브리핑 기록이 아직
// 없는" 반×날짜 조합을 찾는다. 반의 요일 설정(days)으로 "있어야 할 수업일"을
// 계산하고, 그 범위의 실제 저장 기록(반+날짜만 대조 — 교시가 나뉜 반이라도
// 어느 한 교시라도 기록이 있으면 "입력됨"으로 취급하는 단순화된 판정이다)과
// 비교해 빠진 것만 남긴다. 범위가 너무 넓으면 Notion 조회량이 커지므로
// 최대 92일(약 3개월)로 제한한다.
const CLASS_RECORD_GAP_MAX_DAYS = 92;

export async function findClassRecordGaps(from: string, to: string, includeExamClasses = false) {
  const fromDate = new Date(`${from}T00:00:00Z`);
  const toDate = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
    throw new Error("날짜 범위가 올바르지 않습니다.");
  }
  const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86400000) + 1;
  if (spanDays > CLASS_RECORD_GAP_MAX_DAYS) {
    throw new Error(`조회 기간은 최대 ${CLASS_RECORD_GAP_MAX_DAYS}일까지 가능합니다.`);
  }

  const KOREAN_WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
  const [allClasses, recordPages] = await Promise.all([
    listClasses(),
    getDbProvider() === "postgres"
      ? pgQueryRaw("CLASS_PROGRESS", `record_date=gte.${from}&record_date=lte.${to}`)
      : queryAllPages({
          data_source_id: DB.CLASS_PROGRESS,
          filter: { and: [{ property: "날짜", date: { on_or_after: from } }, { property: "날짜", date: { on_or_before: to } }] },
        }),
  ]);

  const filledKeys = new Set<string>();
  if (getDbProvider() === "postgres") {
    for (const r of recordPages.filter(pgNotArchived)) {
      const date = (r.record_date as string | null) ?? null;
      if (!date) continue;
      // 학생별 기록이 만들어지지 않은 수업은 "기록 완료"로 보지 않는다 — EXAM AI가
      // 반 진도/과제만 먼저 넣어둔 행(student_records_created=false, 연결된 학생기록
      // 없음)은 출결 입력 전이므로 누락으로 남겨야 한다. 정상 저장 경로
      // (createClassProgress/checkInAttendance)는 학생기록 생성 후 true로 바꾼다.
      // 플래그 값이 없는(null) 이관된 예전 행은 기존처럼 완료로 본다.
      const noStudentRecords =
        r.student_records_created === false && ((r.daily_record_notion_ids as string[] | null) ?? []).length === 0;
      if (noStudentRecords) continue;
      for (const classId of (r.class_notion_ids as string[] | undefined) ?? []) filledKeys.add(`${classId}|${date}`);
    }
  } else {
    for (const p of recordPages as any[]) {
      const date = getDate(p, "날짜");
      if (!date) continue;
      for (const classId of getRelationIds(p, "반")) filledKeys.add(`${classId}|${date}`);
    }
  }

  const classes = allClasses.filter((c) => (includeExamClasses ? true : c.type !== "시험대비") && c.days.length > 0);

  const gaps: { classId: string; className: string; date: string; weekday: string }[] = [];
  for (let cursor = new Date(fromDate); cursor <= toDate; cursor = new Date(cursor.getTime() + 86400000)) {
    const dateStr = cursor.toISOString().slice(0, 10);
    const weekday = KOREAN_WEEKDAYS[cursor.getUTCDay()];
    for (const c of classes) {
      if (!c.days.includes(weekday)) continue;
      if (filledKeys.has(`${c.id}|${dateStr}`)) continue;
      gaps.push({ classId: c.id, className: c.name, date: dateStr, weekday });
    }
  }
  gaps.sort((a, b) => (a.date === b.date ? a.className.localeCompare(b.className, "ko") : a.date.localeCompare(b.date)));
  return gaps;
}

// Updates an existing 오늘 수업 기록 in place: the shared 반별진도 page plus
// each student's 일일기록 row. Students already covered by an existing row
// are updated; any newly-called-up 다른반 student gets a fresh row appended
// (mirrors createClassProgress's row-creation).
//
// subjects/progress/homework/nextAssignment/notice는 선택값이다 — 조교·행정이
// checkInAttendance로 출결/단어통과만 먼저 체크해둘 때는 이 필드들을 아예
// 넘기지 않아, 아직 비어있는(또는 담당교사가 이미 채워둔) 진도/과제 내용을
// 실수로 지우지 않는다. progress가 실제로 채워져 들어오면(=담당교사가 저장한
// 시점) 그 학생에게 아직 브리핑이 없는 경우에 한해 새로 생성한다 — 조교가
// 먼저 체크인해 브리핑 없이 레코드만 만들어진 경우를 보정하기 위함. 이미
// 브리핑이 있는 학생(기존처럼 교사가 처음부터 다 채워 저장한 경우, 또는 오타
// 수정 등으로 재저장하는 경우)은 중복 생성하지 않는다.
type UpdateClassProgressInput = {
  progressId: string;
  classId: string;
  date: string;
  subjects?: string[];
  progress?: string;
  homework?: string;
  nextAssignment?: string;
  notice?: string;
  perStudent: Record<string, PerStudentFlags>;
  extraStudentIds?: string[];
};

// postgres-primary 경로(staff.md PART 13). checkInAttendance도 기존 기록이
// 있으면 이 함수를 그대로 재사용한다(원래 구조 그대로 유지).
async function updateClassProgressPg(input: UpdateClassProgressInput) {
  const progressRow = await pgGetByNotionId("CLASS_PROGRESS", input.progressId);
  if (!progressRow) throw new Error("수업 기록을 찾을 수 없습니다.");
  const classes = await listClasses();
  const cls = classes.find((c) => c.id === input.classId);
  if (!cls) throw new Error("반을 찾을 수 없습니다.");
  const studentIds = Array.from(new Set([...cls.studentIds, ...(input.extraStudentIds ?? [])]));

  const patch: Record<string, unknown> = {};
  if (input.subjects !== undefined) patch.subjects = input.subjects;
  if (input.progress !== undefined) patch.progress_content = input.progress;
  if (input.homework !== undefined) patch.homework_content = input.homework;
  if (input.nextAssignment !== undefined) patch.next_test = input.nextAssignment;
  if (input.notice !== undefined) patch.notice = input.notice;
  if (Object.keys(patch).length > 0) await pgPatchById("CLASS_PROGRESS", progressRow.id as string, patch);

  const [existingDailyRows, studentNames, studentPgIdMap] = await Promise.all([
    pgFindDailyRecordsForProgress(progressRow),
    pgStudentNameMap(),
    pgResolveRelationIds("STUDENT", studentIds),
  ]);
  const dailyByStudent = new Map<string, Record<string, unknown>>();
  for (const dp of existingDailyRows) {
    const sid = (dp.student_notion_ids as string[] | null)?.[0];
    if (sid) dailyByStudent.set(sid, dp);
  }

  const progressDisplayId = (progressRow.notion_id as string | null) ?? (progressRow.id as string);
  const newDailyRows: { studentId: string; studentName: string; flags: PerStudentFlags; row: { id: string; notion_id: string | null } }[] = [];
  for (const studentId of studentIds) {
    const flags: PerStudentFlags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
    const dailyPatch: Record<string, unknown> = {
      attendance: flags.absent ? "결석" : flags.late ? "지각" : "출석",
      homework_done: !flags.homeworkIncomplete,
      vocab_result: flags.vocabFail ? "재시험" : "통과",
      note: flags.individualNotice ?? "",
      achievement: serializeAchievementScores(flags.scores ?? []),
    };
    if (input.progress !== undefined) dailyPatch.progress_content = input.progress;

    const existing = dailyByStudent.get(studentId);
    if (existing) {
      await pgPatchById("DAILY_RECORD", existing.id as string, dailyPatch);
    } else {
      const studentName = studentNames.get(studentId) ?? "";
      const row = await pgInsertRow("DAILY_RECORD", {
        title: `${studentName} ${input.date}`,
        student_id: studentPgIdMap.get(studentId) ?? null,
        student_notion_ids: [studentId],
        class_notion_ids: [input.classId],
        record_date: input.date,
        class_progress_notion_ids: [progressDisplayId],
        ...dailyPatch,
      });
      newDailyRows.push({ studentId, studentName, flags, row });
    }
  }

  if (newDailyRows.length > 0) {
    const allIds = [...Array.from(dailyByStudent.values()).map((d) => d.id as string), ...newDailyRows.map((d) => d.row.id)];
    await pgPatchById("CLASS_PROGRESS", progressRow.id as string, { student_records_created: true, daily_record_notion_ids: allIds });
  }

  const newBriefings: { studentId: string; studentName: string; text: string; row: { id: string; notion_id: string | null } }[] = [];
  if (input.progress !== undefined && input.progress.trim() !== "") {
    await Promise.all(
      studentIds.map(async (studentId) => {
        const existingBriefing = await pgQueryRaw(
          "BRIEFING",
          `student_notion_ids=cs.{${encodeURIComponent(studentId)}}&record_date=eq.${input.date}`
        );
        if (existingBriefing.length > 0) return;

        const studentName = studentNames.get(studentId) ?? "";
        const flags: PerStudentFlags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
        const briefingText = formatBriefingText({
          date: input.date,
          subjects: input.subjects,
          className: cls.name,
          studentName,
          progress: input.progress!,
          homework: input.homework ?? "",
          nextAssignment: input.nextAssignment ?? "",
          notice: input.notice ?? "",
          vocabFail: flags.vocabFail,
          homeworkIncomplete: flags.homeworkIncomplete,
          absent: flags.absent,
          individualNotice: flags.individualNotice,
          scores: (flags.scores ?? []).map((s) => ({ type: s.type, raw: achievementScoreToRaw(s) })),
        });
        const row = await pgInsertRow("BRIEFING", {
          title: `${studentName} 데일리브리핑 ${input.date}`,
          student_id: studentPgIdMap.get(studentId) ?? null,
          student_notion_ids: [studentId],
          record_date: input.date,
          briefing_type: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항",
          content: briefingText,
        });
        newBriefings.push({ studentId, studentName, text: briefingText, row });
      })
    );
  }

  fireAndForget("notion:updateClassProgress", async () => {
    const progressNotionId = progressRow.notion_id as string | null;
    if (progressNotionId) {
      const progressPageProperties: any = { 반: { relation: [{ id: input.classId }] } };
      if (input.subjects !== undefined) progressPageProperties.수업과목 = { multi_select: input.subjects.map((name) => ({ name })) };
      if (input.progress !== undefined) progressPageProperties.진도내용 = { rich_text: [{ text: { content: input.progress } }] };
      if (input.homework !== undefined) progressPageProperties.과제내용 = { rich_text: [{ text: { content: input.homework } }] };
      if (input.nextAssignment !== undefined) progressPageProperties.다음시간테스트 = { rich_text: [{ text: { content: input.nextAssignment } }] };
      if (input.notice !== undefined) progressPageProperties.전달사항 = { rich_text: [{ text: { content: input.notice } }] };
      await notion.pages.update({ page_id: progressNotionId, properties: progressPageProperties });
    }

    await Promise.all(
      studentIds.map(async (studentId) => {
        const flags: PerStudentFlags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
        const properties: any = {
          출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
          과제여부: { checkbox: !flags.homeworkIncomplete },
          단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
          비고: { rich_text: [{ text: { content: flags.individualNotice ?? "" } }] },
          성취사항: { rich_text: [{ text: { content: serializeAchievementScores(flags.scores ?? []) } }] },
        };
        if (input.progress !== undefined) properties.진도내용 = { rich_text: [{ text: { content: input.progress } }] };

        const existing = dailyByStudent.get(studentId);
        if (existing?.notion_id) {
          await notion.pages.update({ page_id: existing.notion_id as string, properties });
          return;
        }
        const created = newDailyRows.find((d) => d.studentId === studentId);
        if (created && progressNotionId) {
          const studentName = studentNames.get(studentId) ?? "";
          const daily = await notion.pages.create({
            parent: { data_source_id: DB.DAILY_RECORD } as any,
            properties: {
              제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
              학생: { relation: [{ id: studentId }] },
              반: { relation: [{ id: input.classId }] },
              날짜: { date: { start: input.date } },
              반별진도원본: { relation: [{ id: progressNotionId }] },
              ...properties,
            } as any,
          });
          await pgSetNotionId("DAILY_RECORD", created.row.id, daily.id);
        }
      })
    );

    await Promise.all(
      newBriefings.map(async ({ studentId, studentName, text, row }) => {
        const flags: PerStudentFlags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
        const briefing = await notion.pages.create({
          parent: { data_source_id: DB.BRIEFING } as any,
          properties: {
            제목: { title: [{ text: { content: `${studentName} 데일리브리핑 ${input.date}` } }] },
            학생: { relation: [{ id: studentId }] },
            날짜: { date: { start: input.date } },
            브리핑유형: { select: { name: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항" } },
            브리핑내용: { rich_text: [{ text: { content: text } }] },
          } as any,
        });
        await pgSetNotionId("BRIEFING", row.id, briefing.id);
      })
    );
    console.log("[postgres-primary] updateClassProgress: notion mirror synced", { id: progressRow.id });
  });
}

export async function updateClassProgress(input: UpdateClassProgressInput) {
  if (getDbProvider() === "postgres") return updateClassProgressPg(input);
  const classPage: any = await notion.pages.retrieve({ page_id: input.classId });
  const className = getTitle(classPage, "반이름");
  const classRosterIds = getRelationIds(classPage, "소속학생");
  const studentIds = Array.from(new Set([...classRosterIds, ...(input.extraStudentIds ?? [])]));

  const progressPageProperties: any = { 반: { relation: [{ id: input.classId }] } };
  if (input.subjects !== undefined) progressPageProperties.수업과목 = { multi_select: input.subjects.map((name) => ({ name })) };
  if (input.progress !== undefined) progressPageProperties.진도내용 = { rich_text: [{ text: { content: input.progress } }] };
  if (input.homework !== undefined) progressPageProperties.과제내용 = { rich_text: [{ text: { content: input.homework } }] };
  if (input.nextAssignment !== undefined) progressPageProperties.다음시간테스트 = { rich_text: [{ text: { content: input.nextAssignment } }] };
  if (input.notice !== undefined) progressPageProperties.전달사항 = { rich_text: [{ text: { content: input.notice } }] };
  const updatedProgressPage = await notion.pages.update({ page_id: input.progressId, properties: progressPageProperties });
  await dualWriteEntity("CLASS_PROGRESS", updatedProgressPage);

  const existingDaily = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: { property: "반별진도원본", relation: { contains: input.progressId } },
  });
  const dailyByStudent = new Map<string, any>();
  for (const dp of existingDaily as any[]) {
    const sid = getRelationIds(dp, "학생")[0];
    if (sid) dailyByStudent.set(sid, dp);
  }

  const newDailyIds: string[] = [];
  for (const studentId of studentIds) {
    const flags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
    const properties: any = {
      출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
      과제여부: { checkbox: !flags.homeworkIncomplete },
      단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
      비고: { rich_text: [{ text: { content: flags.individualNotice ?? "" } }] },
      성취사항: { rich_text: [{ text: { content: serializeAchievementScores(flags.scores ?? []) } }] },
    };
    if (input.progress !== undefined) properties.진도내용 = { rich_text: [{ text: { content: input.progress } }] };
    const existing = dailyByStudent.get(studentId);
    if (existing) {
      const updatedDaily = await notion.pages.update({ page_id: existing.id, properties: properties as any });
      await dualWriteEntity("DAILY_RECORD", updatedDaily);
    } else {
      const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
      const studentName = getTitle(studentPage, "이름");
      const daily = await notion.pages.create({
        parent: { data_source_id: DB.DAILY_RECORD } as any,
        properties: {
          제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
          학생: { relation: [{ id: studentId }] },
          반: { relation: [{ id: input.classId }] },
          날짜: { date: { start: input.date } },
          반별진도원본: { relation: [{ id: input.progressId }] },
          ...properties,
        } as any,
      });
      newDailyIds.push(daily.id);
      await dualWriteEntity("DAILY_RECORD", daily);
    }
  }

  if (newDailyIds.length > 0) {
    const allIds = [...Array.from(dailyByStudent.values()).map((d: any) => d.id), ...newDailyIds];
    const updatedProgressPage2 = await notion.pages.update({
      page_id: input.progressId,
      properties: { 학생기록생성됨: { checkbox: true }, 생성된학생기록: { relation: allIds.map((id) => ({ id })) } } as any,
    });
    await dualWriteEntity("CLASS_PROGRESS", updatedProgressPage2);
  }

  if (input.progress !== undefined && input.progress.trim() !== "") {
    await Promise.all(
      studentIds.map(async (studentId) => {
        const existingBriefing = await notion.dataSources.query({
          data_source_id: DB.BRIEFING,
          filter: { and: [{ property: "학생", relation: { contains: studentId } }, { property: "날짜", date: { equals: input.date } }] },
          page_size: 1,
        });
        if (existingBriefing.results.length > 0) return;

        const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
        const studentName = getTitle(studentPage, "이름");
        const flags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
        const briefingText = formatBriefingText({
          date: input.date,
          subjects: input.subjects,
          className,
          studentName,
          progress: input.progress!,
          homework: input.homework ?? "",
          nextAssignment: input.nextAssignment ?? "",
          notice: input.notice ?? "",
          vocabFail: flags.vocabFail,
          homeworkIncomplete: flags.homeworkIncomplete,
          absent: flags.absent,
          individualNotice: flags.individualNotice,
          scores: (flags.scores ?? []).map((s) => ({ type: s.type, raw: achievementScoreToRaw(s) })),
        });
        const newBriefing = await notion.pages.create({
          parent: { data_source_id: DB.BRIEFING } as any,
          properties: {
            제목: { title: [{ text: { content: `${studentName} 데일리브리핑 ${input.date}` } }] },
            학생: { relation: [{ id: studentId }] },
            날짜: { date: { start: input.date } },
            브리핑유형: { select: { name: !flags.absent && (flags.vocabFail || flags.homeworkIncomplete) ? "주의" : "전달사항" } },
            브리핑내용: { rich_text: [{ text: { content: briefingText } }] },
          } as any,
        });
        await dualWriteEntity("BRIEFING", newBriefing);
      })
    );
  }
}

// 조교·행정이 진도 내용 없이 결석/단어통과여부만 빠르게 체크하는 경로.
// 이미 그 반/날짜의 수업 기록(DB③)이 있으면 그 위에 출결/단어테스트결과만
// 얹어 업데이트하고(updateClassProgress에 진도 관련 필드는 아예 넘기지 않아
// 기존 내용을 지우지 않음), 없으면 진도/과제가 빈 채로 골격만 만들어둔다 —
// 담당교사가 나중에 같은 반/날짜로 "오늘 수업 기록"을 열면 그대로 불러와
// 진도를 채워 저장할 수 있고(getClassProgressForEdit), 그 시점에 브리핑이
// 생성된다(updateClassProgress의 브리핑 보정 로직).
export async function checkInAttendance(input: {
  classId: string;
  date: string;
  perStudent: Record<string, { vocabFail: boolean; homeworkIncomplete: boolean; absent: boolean; late?: boolean }>;
  extraStudentIds?: string[];
  // createClassProgress 참고 — 같은 반이 교시로 나뉜 경우에만 지정.
  period?: string;
}): Promise<{ progressId: string; created: boolean }> {
  const existing = await getClassProgressForEdit(input.classId, input.date, input.period);
  if (existing) {
    await updateClassProgress({
      progressId: existing.progressId,
      classId: input.classId,
      date: input.date,
      perStudent: input.perStudent,
      extraStudentIds: input.extraStudentIds,
    });
    return { progressId: existing.progressId, created: false };
  }

  if (getDbProvider() === "postgres") {
    const classes = await listClasses();
    const cls = classes.find((c) => c.id === input.classId);
    if (!cls) throw new Error("반을 찾을 수 없습니다.");
    const studentIds = Array.from(new Set([...cls.studentIds, ...(input.extraStudentIds ?? [])]));
    const [classPgId, studentNames, studentPgIdMap] = await Promise.all([
      pgResolveRelationId("CLASS", input.classId),
      pgStudentNameMap(),
      pgResolveRelationIds("STUDENT", studentIds),
    ]);

    const progressRow = await pgInsertRow("CLASS_PROGRESS", {
      title: `${input.date} ${cls.name}${input.period ? ` ${input.period}` : ""} 진도`,
      class_id: classPgId,
      class_notion_ids: [input.classId],
      record_date: input.date,
      period: input.period || null,
      student_records_created: false,
    });
    const progressDisplayId = progressRow.id;

    const settled = await Promise.allSettled(
      studentIds.map(async (studentId) => {
        const studentName = studentNames.get(studentId) ?? "";
        const flags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
        const row = await pgInsertRow("DAILY_RECORD", {
          title: `${studentName} ${input.date}`,
          student_id: studentPgIdMap.get(studentId) ?? null,
          student_notion_ids: [studentId],
          class_notion_ids: [input.classId],
          record_date: input.date,
          attendance: flags.absent ? "결석" : flags.late ? "지각" : "출석",
          homework_done: !flags.homeworkIncomplete,
          vocab_result: flags.vocabFail ? "재시험" : "통과",
          class_progress_notion_ids: [progressDisplayId],
        });
        return { studentId, studentName, flags, row };
      })
    );
    const succeeded = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failedStudentIds = studentIds.filter((_, i) => settled[i].status === "rejected");
    await pgPatchById("CLASS_PROGRESS", progressRow.id, {
      student_records_created: succeeded.length > 0,
      daily_record_notion_ids: succeeded.map((s) => s.row.id),
    });
    if (failedStudentIds.length > 0) {
      console.error("[postgres-primary] checkInAttendance: 일부 학생 출결 저장 실패", { progressId: progressDisplayId, failedStudentIds });
      throw new Error(`다음 학생의 출결 저장에 실패했습니다: ${failedStudentIds.map((id) => studentNames.get(id) ?? id).join(", ")}`);
    }

    fireAndForget("notion:checkInAttendance", async () => {
      const classPage: any = await notion.pages.retrieve({ page_id: input.classId }).catch(() => null);
      const className = classPage ? getTitle(classPage, "반이름") : cls.name;
      const progressPage = await notion.pages.create({
        parent: { data_source_id: DB.CLASS_PROGRESS } as any,
        properties: {
          제목: { title: [{ text: { content: `${input.date} ${className}${input.period ? ` ${input.period}` : ""} 진도` } }] },
          반: { relation: [{ id: input.classId }] },
          날짜: { date: { start: input.date } },
          ...(input.period ? { 교시: { select: { name: input.period } } } : {}),
        } as any,
      });
      await pgSetNotionId("CLASS_PROGRESS", progressRow.id, progressPage.id);
      await Promise.all(
        succeeded.map(async ({ studentId, studentName, flags, row }) => {
          const daily = await notion.pages.create({
            parent: { data_source_id: DB.DAILY_RECORD } as any,
            properties: {
              제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
              학생: { relation: [{ id: studentId }] },
              반: { relation: [{ id: input.classId }] },
              날짜: { date: { start: input.date } },
              출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
              과제여부: { checkbox: !flags.homeworkIncomplete },
              단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
              반별진도원본: { relation: [{ id: progressPage.id }] },
            } as any,
          });
          await pgSetNotionId("DAILY_RECORD", row.id, daily.id);
        })
      );
      console.log("[postgres-primary] checkInAttendance: notion mirror synced", { id: progressRow.id });
    });

    return { progressId: progressDisplayId, created: true };
  }

  const classPage: any = await notion.pages.retrieve({ page_id: input.classId });
  const className = getTitle(classPage, "반이름");
  const classRosterIds = getRelationIds(classPage, "소속학생");
  const studentIds = Array.from(new Set([...classRosterIds, ...(input.extraStudentIds ?? [])]));

  const progressPage = await notion.pages.create({
    parent: { data_source_id: DB.CLASS_PROGRESS } as any,
    properties: {
      제목: { title: [{ text: { content: `${input.date} ${className}${input.period ? ` ${input.period}` : ""} 진도` } }] },
      반: { relation: [{ id: input.classId }] },
      날짜: { date: { start: input.date } },
      ...(input.period ? { 교시: { select: { name: input.period } } } : {}),
    } as any,
  });

  const dailyRecordIds: string[] = [];
  for (const studentId of studentIds) {
    const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
    const studentName = getTitle(studentPage, "이름");
    const flags = input.perStudent[studentId] ?? { vocabFail: false, homeworkIncomplete: false, absent: false, late: false };
    const daily = await notion.pages.create({
      parent: { data_source_id: DB.DAILY_RECORD } as any,
      properties: {
        제목: { title: [{ text: { content: `${studentName} ${input.date}` } }] },
        학생: { relation: [{ id: studentId }] },
        반: { relation: [{ id: input.classId }] },
        날짜: { date: { start: input.date } },
        출결: { select: { name: flags.absent ? "결석" : flags.late ? "지각" : "출석" } },
        과제여부: { checkbox: !flags.homeworkIncomplete },
        단어테스트결과: { select: { name: flags.vocabFail ? "재시험" : "통과" } },
        반별진도원본: { relation: [{ id: progressPage.id }] },
      } as any,
    });
    dailyRecordIds.push(daily.id);
    await dualWriteEntity("DAILY_RECORD", daily);
  }

  const finalProgressPage = await notion.pages.update({
    page_id: progressPage.id,
    properties: { 학생기록생성됨: { checkbox: true }, 생성된학생기록: { relation: dailyRecordIds.map((id) => ({ id })) } } as any,
  });
  await dualWriteEntity("CLASS_PROGRESS", finalProgressPage);

  return { progressId: progressPage.id, created: true };
}

// ---- Recent-activity feeds (dashboard "최근 10개 + 전체보기" widgets) ----

async function studentNameMap(): Promise<Map<string, string>> {
  const students = await searchStudents("");
  return new Map(students.map((s) => [s.id, s.name]));
}

function firstRelationName(page: Page, prop: string, names: Map<string, string>): string {
  const ids = getRelationIds(page, prop);
  if (ids.length === 0) return "-";
  return names.get(ids[0]) ?? "-";
}

// 원장 대시보드 "긴급상담" 카드용 — 입력유형=긴급상담요청 중 아직 처리 안 된
// 것만, 전체 이력을 훑는 getRecentAdminInbox와 달리 날짜 무관하게(급한 건은
// 하루만 보여주면 놓칠 수 있어) 필터링해서 가져온다.
export async function getUrgentCounselingRequests() {
  if (getDbProvider() === "postgres") {
    const [rows, names, briefs] = await Promise.all([
      pgQueryRaw("ADMIN_INBOX", `input_type=eq.${encodeURIComponent("긴급상담요청")}&complete=eq.false`),
      studentNameMap(),
      studentSchoolGradeMap(),
    ]);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((b.start_date as string) ?? "").localeCompare((a.start_date as string) ?? ""))
      .map((r) => {
        const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
        const brief = studentId ? briefs.get(studentId) : undefined;
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.start_date as string | null) ?? null,
          studentId,
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          school: brief?.school ?? "",
          grade: brief?.grade ?? null,
          content: (r.content as string) ?? "",
          owner: (r.owner_text as string) ?? "",
          enteredBy: (r.entered_by as string) ?? "",
        };
      });
  }
  const [results, names, briefs] = await Promise.all([
    queryAllPages({
      data_source_id: DB.ADMIN_INBOX,
      filter: {
        and: [
          { property: "입력유형", select: { equals: "긴급상담요청" } },
          { property: "처리완료", checkbox: { equals: false } },
        ],
      },
      sorts: [{ property: "날짜", direction: "descending" }],
    }),
    studentNameMap(),
    studentSchoolGradeMap(),
  ]);
  return results.map((p: any) => {
    const studentId = getRelationIds(p, "대상학생")[0] ?? null;
    const brief = studentId ? briefs.get(studentId) : undefined;
    return {
      id: p.id,
      date: getDate(p, "날짜"),
      studentId,
      studentName: firstRelationName(p, "대상학생", names),
      school: brief?.school ?? "",
      grade: brief?.grade ?? null,
      content: getRichText(p, "내용"),
      owner: getRichText(p, "담당자"),
      enteredBy: getRichText(p, "입력자"),
    };
  });
}

export async function getRecentAdminInbox() {
  if (getDbProvider() === "postgres") {
    const [rows, names, briefs] = await Promise.all([pgQueryRaw("ADMIN_INBOX", "select=*"), studentNameMap(), studentSchoolGradeMap()]);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((b.created_at as string) ?? "").localeCompare((a.created_at as string) ?? ""))
      .map((r) => {
        const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
        const brief = studentId ? briefs.get(studentId) : undefined;
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.start_date as string | null) ?? null,
          endDate: (r.end_date as string | null) ?? null,
          type: (r.input_type as string | null) ?? null,
          studentId,
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          studentSchool: brief?.school ?? "",
          studentGrade: brief?.grade ?? null,
          content: (r.content as string) ?? "",
          done: !!r.complete,
          enteredBy: (r.entered_by as string) ?? "",
          owner: (r.owner_text as string) ?? "",
        };
      });
  }
  const [results, names, briefs] = await Promise.all([
    queryAllPages({
      data_source_id: DB.ADMIN_INBOX,
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    }),
    studentNameMap(),
    studentSchoolGradeMap(),
  ]);
  return results.map((p: any) => {
    const studentId = getRelationIds(p, "대상학생")[0] ?? null;
    const brief = studentId ? briefs.get(studentId) : undefined;
    return {
      id: p.id,
      date: getDate(p, "날짜"),
      endDate: getDate(p, "종료일"),
      type: getSelect(p, "입력유형"),
      studentId,
      studentName: firstRelationName(p, "대상학생", names),
      studentSchool: brief?.school ?? "",
      studentGrade: brief?.grade ?? null,
      content: getRichText(p, "내용"),
      done: getCheckbox(p, "처리완료"),
      enteredBy: getRichText(p, "입력자"),
      owner: getRichText(p, "담당자"),
    };
  });
}

export async function getRecentBriefings() {
  if (getDbProvider() === "postgres") {
    const [rows, names] = await Promise.all([pgQueryRaw("BRIEFING", "select=*"), studentNameMap()]);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((b.record_date as string) ?? "").localeCompare((a.record_date as string) ?? ""))
      .map((r) => {
        const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.record_date as string | null) ?? null,
          type: (r.briefing_type as string | null) ?? null,
          studentId,
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          content: (r.content as string) ?? "",
        };
      });
  }
  const [results, names] = await Promise.all([
    queryAllPages({
      data_source_id: DB.BRIEFING,
      sorts: [{ property: "날짜", direction: "descending" }],
    }),
    studentNameMap(),
  ]);
  return results.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    type: getSelect(p, "브리핑유형"),
    studentId: getRelationIds(p, "학생")[0] ?? null,
    studentName: firstRelationName(p, "학생", names),
    content: getRichText(p, "브리핑내용"),
  }));
}

export async function getRecentCounseling() {
  if (getDbProvider() === "postgres") {
    const [rows, names, briefs] = await Promise.all([pgQueryRaw("COUNSELING", "select=*"), studentNameMap(), studentSchoolGradeMap()]);
    return rows
      .filter(pgNotArchived)
      .sort((a, b) => ((b.created_at as string) ?? "").localeCompare((a.created_at as string) ?? ""))
      .map((r) => {
        const studentId = (r.student_notion_ids as string[] | undefined)?.[0] ?? null;
        const brief = studentId ? briefs.get(studentId) : undefined;
        return {
          id: (r.notion_id as string | null) ?? (r.id as string),
          date: (r.record_date as string | null) ?? null,
          studentId,
          studentName: studentId ? names.get(studentId) ?? "-" : "-",
          studentSchool: brief?.school ?? "",
          studentGrade: brief?.grade ?? null,
          counselor: (r.counselor as string) ?? "",
          transcript: (r.transcript as string) ?? "",
          content: (r.content as string) ?? "",
          followUp: (r.follow_up as string) ?? "",
          enteredBy: (r.entered_by as string) ?? "",
        };
      });
  }
  const [results, names, briefs] = await Promise.all([
    queryAllPages({
      data_source_id: DB.COUNSELING,
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    }),
    studentNameMap(),
    studentSchoolGradeMap(),
  ]);
  return results.map((p: any) => {
    const studentId = getRelationIds(p, "학생")[0] ?? null;
    const brief = studentId ? briefs.get(studentId) : undefined;
    return {
      id: p.id,
      date: getDate(p, "날짜"),
      studentId,
      studentName: firstRelationName(p, "학생", names),
      studentSchool: brief?.school ?? "",
      studentGrade: brief?.grade ?? null,
      counselor: getRichText(p, "상담자"),
      transcript: getRichText(p, "전사내용"),
      content: getRichText(p, "상담내용"),
      followUp: getRichText(p, "후속조치"),
      enteredBy: getRichText(p, "입력자"),
    };
  });
}

function notionUpdateCounseling(id: string, input: { counselor?: string; date?: string; transcript?: string; summary?: string; followUp?: string }) {
  const properties: any = {};
  if (input.counselor !== undefined) properties["상담자"] = { rich_text: [{ text: { content: input.counselor } }] };
  if (input.date) properties["날짜"] = { date: { start: input.date } };
  if (input.transcript !== undefined) properties["전사내용"] = { rich_text: [{ text: { content: input.transcript } }] };
  if (input.summary !== undefined) properties["상담내용"] = { rich_text: [{ text: { content: input.summary } }] };
  if (input.followUp !== undefined) properties["후속조치"] = { rich_text: [{ text: { content: input.followUp } }] };
  return notion.pages.update({ page_id: id, properties });
}

// API 라우트의 "본인이 입력한 항목만 수정/삭제 가능" 권한 체크와
// 긴급상담요청 완료처리가 지금까지 notion.pages.retrieve를 직접 썼다 —
// postgres-primary로 막 만들어진(notion_id 아직 없는) 항목에서 항상 실패해
// 수정/삭제/완료처리 자체가 막히는 버그였다(목록엔 보이지만 클릭하면
// 깨지는 패턴, staff.md PART 23). dual-id 조회로 대체.
export async function getCounselingEntryEnteredBy(id: string): Promise<string> {
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("COUNSELING", id);
    return (row?.entered_by as string) ?? "";
  }
  const page: any = await notion.pages.retrieve({ page_id: id }).catch(() => null);
  return page ? getRichText(page, "입력자") : "";
}

export async function getAdminInboxEntry(
  id: string
): Promise<{ studentId: string | null; content: string; owner: string; enteredBy: string } | null> {
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("ADMIN_INBOX", id);
    if (!row) return null;
    return {
      studentId: (row.student_notion_ids as string[] | undefined)?.[0] ?? null,
      content: (row.content as string) ?? "",
      owner: (row.owner_text as string) ?? "",
      enteredBy: (row.entered_by as string) ?? "",
    };
  }
  const page: any = await notion.pages.retrieve({ page_id: id }).catch(() => null);
  if (!page) return null;
  return {
    studentId: getRelationIds(page, "대상학생")[0] ?? null,
    content: getRichText(page, "내용"),
    owner: getRichText(page, "담당자"),
    enteredBy: getRichText(page, "입력자"),
  };
}

export async function updateCounselingEntry(
  id: string,
  input: { counselor?: string; date?: string; transcript?: string; summary?: string; followUp?: string }
) {
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.counselor !== undefined) patch.counselor = input.counselor;
    if (input.date) patch.record_date = input.date;
    if (input.transcript !== undefined) patch.transcript = input.transcript;
    if (input.summary !== undefined) patch.content = input.summary;
    if (input.followUp !== undefined) patch.follow_up = input.followUp;
    await pgPatchByNotionId("COUNSELING", id, patch);
    fireAndForget("notion:updateCounselingEntry", () => notionUpdateCounseling(id, input));
    return;
  }
  const updated = await notionUpdateCounseling(id, input);
  await dualWriteEntity("COUNSELING", updated);
}

export async function deleteCounselingEntry(id: string) {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("COUNSELING", id);
    fireAndForget("notion:deleteCounselingEntry", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("COUNSELING", archived);
}

function notionUpdateAdminInbox(id: string, input: { type?: string; content?: string; startDate?: string; endDate?: string; owner?: string; done?: boolean }) {
  const properties: any = {};
  if (input.type) properties["입력유형"] = { select: { name: input.type } };
  if (input.content !== undefined) properties["내용"] = { rich_text: [{ text: { content: input.content } }] };
  if (input.startDate) properties["날짜"] = { date: { start: input.startDate } };
  if (input.endDate !== undefined) {
    properties["종료일"] = input.endDate ? { date: { start: input.endDate } } : { date: null };
  }
  if (input.owner !== undefined) properties["담당자"] = { rich_text: [{ text: { content: input.owner } }] };
  if (input.done !== undefined) properties["처리완료"] = { checkbox: input.done };
  return notion.pages.update({ page_id: id, properties });
}

export async function updateAdminInboxEntry(
  id: string,
  input: { type?: string; content?: string; startDate?: string; endDate?: string; owner?: string; done?: boolean }
) {
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.type) patch.input_type = input.type;
    if (input.content !== undefined) patch.content = input.content;
    if (input.startDate) patch.start_date = input.startDate;
    if (input.endDate !== undefined) patch.end_date = input.endDate || null;
    if (input.owner !== undefined) patch.owner_text = input.owner;
    if (input.done !== undefined) patch.complete = input.done;
    await pgPatchByNotionId("ADMIN_INBOX", id, patch);
    fireAndForget("notion:updateAdminInboxEntry", () => notionUpdateAdminInbox(id, input));
    return;
  }
  const updated = await notionUpdateAdminInbox(id, input);
  await dualWriteEntity("ADMIN_INBOX", updated);
}

// 자연어 정정 후보용(읽기 전용): 기간이 sinceDate 이후이거나 sinceIso 이후 입력된, 삭제(보관)
// 안 된 행정실 기록 원본 행. 지점 격리는 pgQueryRaw의 branch_id 필터 그대로.
export async function listAdminInboxCorrectionRows(sinceDate: string, sinceIso: string): Promise<Record<string, unknown>[]> {
  if (getDbProvider() !== "postgres") return [];
  const rows = await pgQueryRaw(
    "ADMIN_INBOX",
    `or=(start_date.gte.${sinceDate},end_date.gte.${sinceDate},created_at.gte.${encodeURIComponent(sinceIso)})`
  );
  return rows.filter(pgNotArchived);
}

// 행정실 기록 한 건(삭제 안 된 것만) — 정정 대상 재확인용.
export async function getActiveAdminInboxRow(id: string): Promise<Record<string, unknown> | null> {
  if (getDbProvider() !== "postgres") return null;
  const row = await pgGetByNotionId("ADMIN_INBOX", id);
  return row && pgNotArchived(row) ? row : null;
}

export async function deleteAdminInboxEntry(id: string) {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("ADMIN_INBOX", id);
    fireAndForget("notion:deleteAdminInboxEntry", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("ADMIN_INBOX", archived);
}

// "결석예정"으로 등록된 날짜에 이미 저장된 "오늘 수업 기록"(DB⑥ 일별기록)이
// 있으면, 그 학생의 출결을 결석으로 맞춰 자연어/수동 입력 어느 쪽으로 결석을
// 알려도 실제 출결 통계에 곧바로 반영되게 한다. 아직 그 반의 수업 기록 자체가
// 없는 날짜(수업 전에 미리 알린 경우)는 업데이트할 대상이 없으므로 그냥 지나가고,
// 대신 ClassRecordForm이 결석예정 명단을 조회해 체크박스 기본값으로 반영한다
// (getPlannedAbsentStudentIds 참고).
async function syncAttendanceForPlannedAbsence(studentId: string, date: string) {
  if (getDbProvider() === "postgres") {
    const studentPgId = await pgResolveRelationId("STUDENT", studentId);
    if (studentPgId) {
      const rows = await pgQuery("DAILY_RECORD", { student_id: studentPgId, record_date: date });
      await Promise.all(
        rows.map(async (r) => {
          const notionId = r.notion_id as string | null;
          if (!notionId) return;
          await pgPatchByNotionId("DAILY_RECORD", notionId, { attendance: "결석" });
          fireAndForget("notion:syncAttendanceForPlannedAbsence", () =>
            notion.pages.update({ page_id: notionId, properties: { 출결: { select: { name: "결석" } } } as any })
          );
        })
      );
      return;
    }
  }
  const records = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: {
      and: [
        { property: "학생", relation: { contains: studentId } },
        { property: "날짜", date: { equals: date } },
      ],
    },
  });
  await Promise.all(
    (records as any[]).map(async (r) => {
      const updated = await notion.pages.update({ page_id: r.id, properties: { 출결: { select: { name: "결석" } } } as any });
      await dualWriteEntity("DAILY_RECORD", updated);
    })
  );
}

// ClassRecordForm이 아직 저장된 적 없는 반/날짜를 열었을 때도 결석 체크박스를
// 미리 체크해 보여줄 수 있도록, 주어진 날짜에 "결석예정"으로 등록된 학생 id
// 목록을 돌려준다.
// staff.md PART 24: postgres-primary로 전환 완료(그동안 미룬 이유였던
// "수업진도/출결 전환 범위 밖"은 이미 해소됨). 이 결과는 "결석예정
// 체크박스를 미리 켜두는" 편의 기능일 뿐이라, 실패해도 수업 기록 입력
// 화면 전체(getClassProgressForEdit)가 막히면 안 된다 — try/catch
// 안전망은 그대로 유지하고 조용히 빈 배열로 폴백, 로그만 남긴다.
export async function getPlannedAbsentStudentIds(date: string): Promise<string[]> {
  try {
    if (getDbProvider() === "postgres") {
      const [byDate, byRange] = await Promise.all([
        pgQueryRaw("ADMIN_INBOX", `input_type=eq.${encodeURIComponent("결석예정")}&start_date=eq.${date}`),
        pgQueryRaw("ADMIN_INBOX", `input_type=eq.${encodeURIComponent("결석예정")}&start_date=lte.${date}&end_date=gte.${date}`),
      ]);
      const ids = new Set<string>();
      for (const r of [...byDate, ...byRange].filter(pgNotArchived)) {
        const sid = (r.student_notion_ids as string[] | undefined)?.[0];
        if (sid) ids.add(sid);
      }
      return Array.from(ids);
    }
    const [byDate, byRange] = await Promise.all([
      queryAllPages({
        data_source_id: DB.ADMIN_INBOX,
        filter: {
          and: [
            { property: "입력유형", select: { equals: "결석예정" } },
            { property: "날짜", date: { equals: date } },
          ],
        },
      }),
      queryAllPages({
        data_source_id: DB.ADMIN_INBOX,
        filter: {
          and: [
            { property: "입력유형", select: { equals: "결석예정" } },
            { property: "날짜", date: { on_or_before: date } },
            { property: "종료일", date: { on_or_after: date } },
          ],
        },
      }),
    ]);
    const ids = new Set<string>();
    for (const p of [...byDate, ...byRange] as any[]) {
      const sid = getRelationIds(p, "대상학생")[0];
      if (sid) ids.add(sid);
    }
    return Array.from(ids);
  } catch (err) {
    console.error("getPlannedAbsentStudentIds failed — falling back to empty (수업 기록 입력 자체는 막지 않음)", err);
    return [];
  }
}

function notionCreateAdminInbox(input: {
  type: string;
  studentId: string | null;
  studentName: string;
  content: string;
  startDate: string;
  endDate?: string;
  enteredBy?: string;
  owner?: string;
}) {
  return notion.pages.create({
    parent: { data_source_id: DB.ADMIN_INBOX } as any,
    properties: {
      제목: { title: [{ text: { content: `${input.type} - ${input.studentName}` } }] },
      입력유형: { select: { name: input.type } },
      ...(input.studentId ? { 대상학생: { relation: [{ id: input.studentId }] } } : {}),
      날짜: { date: { start: input.startDate } },
      ...(input.endDate ? { 종료일: { date: { start: input.endDate } } } : {}),
      내용: { rich_text: [{ text: { content: input.content } }] },
      처리완료: { checkbox: false },
      ...(input.enteredBy ? { 입력자: { rich_text: [{ text: { content: input.enteredBy } }] } } : {}),
      ...(input.owner ? { 담당자: { rich_text: [{ text: { content: input.owner } }] } } : {}),
    } as any,
  });
}

export async function createAdminInboxEntry(input: {
  type: string;
  studentId: string | null;
  content: string;
  startDate?: string;
  endDate?: string;
  enteredBy?: string;
  owner?: string;
}) {
  const startDate = input.startDate || todayKST();

  if (getDbProvider() === "postgres") {
    const studentRow = input.studentId ? await pgGetByNotionId("STUDENT", input.studentId) : null;
    const studentName = input.studentId ? (studentRow?.name as string | undefined) ?? "전체" : "전체";
    const studentPgId = input.studentId ? await pgResolveRelationId("STUDENT", input.studentId) : null;
    const row = await pgInsertRow("ADMIN_INBOX", {
      title: `${input.type} - ${studentName}`,
      input_type: input.type,
      student_notion_ids: input.studentId ? [input.studentId] : [],
      student_id: studentPgId,
      start_date: startDate,
      end_date: input.endDate ?? null,
      content: input.content,
      complete: false,
      entered_by: input.enteredBy ?? null,
      owner_text: input.owner ?? null,
    });
    fireAndForget("notion:createAdminInboxEntry", async () => {
      const created = await notionCreateAdminInbox({ ...input, studentName, startDate });
      await pgSetNotionId("ADMIN_INBOX", row.id, created.id);
    });
  } else {
    const studentName = input.studentId
      ? getTitle((await notion.pages.retrieve({ page_id: input.studentId })) as any, "이름")
      : "전체";
    const created = await notionCreateAdminInbox({ ...input, studentName, startDate });
    await dualWriteEntity("ADMIN_INBOX", created);
  }

  if (input.type === "결석예정" && input.studentId) {
    const endDate = input.endDate || startDate;
    // 날짜 오입력으로 범위가 지나치게 넓어지는 경우에 대비한 안전장치 —
    // 결석예정은 통상 며칠 내 기간이라 90일이면 충분하다.
    for (let d = startDate, i = 0; d <= endDate && i < 90; d = addDaysToDate(d, 1), i++) {
      await syncAttendanceForPlannedAbsence(input.studentId, d);
    }
  }
}

// 등원일이 오늘이거나 이미 지났는데 상태가 아직 대기생이면 그 자리에서
// 바로 재원으로 전환한다. 매일 새벽 크론(promoteWaitlistedStudents)이
// 놓친 학생을 다음날까지 기다리지 않도록, 등원일을 입력/수정하는 모든
// 경로(학생등록, 학생정보수정, 오늘의 일정 "신입생 첫등원" 수정)에서
// 즉시 반영한다. 상태를 캐시 없이 매번 다시 읽는 이유: 이 함수를 부르는
// 쪽은 보통 상태를 같이 넘기지 않으므로(등원일만 입력) 최신값을 확인해야
// "이미 재원/휴원/퇴원인 학생을 실수로 되돌리지" 않는다.
async function autoPromoteFromEnrolledAt(studentId: string, enrolledAt: string | undefined) {
  if (!enrolledAt || enrolledAt > todayKST()) return;
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("STUDENT", studentId);
    if ((row?.status as string | null) === "대기생") {
      await pgPatchByNotionId("STUDENT", studentId, { status: "재원" });
      fireAndForget("notion:autoPromoteFromEnrolledAt", () =>
        notion.pages.update({ page_id: studentId, properties: { 상태: { select: { name: "재원" } } } as any })
      );
    }
    return;
  }
  const page: any = await notion.pages.retrieve({ page_id: studentId });
  if (getSelect(page, "상태") === "대기생") {
    const updated = await notion.pages.update({ page_id: studentId, properties: { 상태: { select: { name: "재원" } } } as any });
    await dualWriteEntity("STUDENT", updated);
  }
}

export async function updateStudentInfo(input: {
  studentId: string;
  enrolledAt?: string;
  tuitionDay?: number;
  learningLevel?: string;
  action?: string;
  actionOwner?: string;
  actionAlarmDate?: string;
}) {
  function buildProperties() {
    const properties: any = {};
    if (input.enrolledAt) properties["등원일"] = { date: { start: input.enrolledAt } };
    if (input.tuitionDay !== undefined) properties["회비일"] = { number: input.tuitionDay };
    if (input.learningLevel !== undefined)
      properties["학습레벨"] = { rich_text: [{ text: { content: input.learningLevel } }] };
    if (input.action !== undefined) properties["조치"] = { rich_text: [{ text: { content: input.action } }] };
    if (input.actionOwner !== undefined)
      properties["조치담당자"] = { rich_text: [{ text: { content: input.actionOwner } }] };
    if (input.actionAlarmDate) properties["조치알람일"] = { date: { start: input.actionAlarmDate } };
    return properties;
  }

  const ownerId = input.action && input.actionOwner ? await findStaffIdByName(input.actionOwner) : null;

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.enrolledAt) patch.attendance_started_on = input.enrolledAt;
    if (input.tuitionDay !== undefined) patch.fee_day = input.tuitionDay;
    if (input.learningLevel !== undefined) patch.learning_level = input.learningLevel;
    if (input.action !== undefined) patch.action = input.action;
    if (input.actionOwner !== undefined) patch.action_assignee_text = input.actionOwner;
    if (input.actionAlarmDate) patch.action_alarm_on = input.actionAlarmDate;
    await pgPatchByNotionId("STUDENT", input.studentId, patch);
    fireAndForget("notion:updateStudentInfo", () => notion.pages.update({ page_id: input.studentId, properties: buildProperties() }));
    await autoPromoteFromEnrolledAt(input.studentId, input.enrolledAt);

    if (input.action) {
      const ownerPgId = await pgResolveRelationId("STAFF", ownerId);
      const dueDate = input.actionAlarmDate || todayKST();
      const row = await pgInsertRow("TODO", {
        title: input.action,
        type: "조치사항",
        student_notion_ids: [input.studentId],
        staff_notion_ids: ownerId ? [ownerId] : [],
        staff_id: ownerPgId,
        due_date: dueDate,
        complete: false,
        priority: "보통",
      });
      fireAndForget("notion:updateStudentInfo:actionTask", async () => {
        const actionTask = await notion.pages.create({
          parent: { data_source_id: DB.TODO } as any,
          properties: {
            제목: { title: [{ text: { content: input.action! } }] },
            유형: { select: { name: "조치사항" } },
            관련학생: { relation: [{ id: input.studentId }] },
            ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
            예정일: { date: { start: dueDate } },
            완료여부: { checkbox: false },
            우선순위: { select: { name: "보통" } },
          } as any,
        });
        await pgSetNotionId("TODO", row.id, actionTask.id);
      });
    }
    return;
  }

  const updated = await notion.pages.update({ page_id: input.studentId, properties: buildProperties() });
  await dualWriteEntity("STUDENT", updated);
  await autoPromoteFromEnrolledAt(input.studentId, input.enrolledAt);

  // DB②의 조치/조치담당자/조치알람일은 매번 덮어써지는 "현재 상태" 필드라
  // 이력이 남지 않는다. action이 있을 때는 DB⑱에 조치사항 유형 레코드를
  // 하나 더 남겨서, 학생별 히스토리(StudentHistoryModal)에서 언제 어떤
  // 조치가 있었는지 계속 확인할 수 있게 한다.
  if (input.action) {
    const actionTask = await notion.pages.create({
      parent: { data_source_id: DB.TODO } as any,
      properties: {
        제목: { title: [{ text: { content: input.action } }] },
        유형: { select: { name: "조치사항" } },
        관련학생: { relation: [{ id: input.studentId }] },
        ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
        예정일: { date: { start: input.actionAlarmDate || todayKST() } },
        완료여부: { checkbox: false },
        우선순위: { select: { name: "보통" } },
      } as any,
    });
    await dualWriteEntity("TODO", actionTask);
  }
}

// Minimal DB② student record, created on the fly when a 자연어 입력 mentions
// a name that isn't in the roster and staff confirm it should be a new
// student rather than a typo. Everything else (학년/연락처 등) is left for
// staff to fill in later via the 학생정보수정 form — 학교 is filled in when
// the input text happened to mention it, otherwise left blank rather than
// guessed at.
export async function createMinimalStudent(name: string, school?: string): Promise<string> {
  if (getDbProvider() === "postgres") {
    const row = await pgInsertRow("STUDENT", {
      name,
      status: "재원",
      attendance_started_on: todayKST(),
      school: school ?? null,
      class_notion_ids: [],
    });
    console.log("[postgres-primary] createMinimalStudent: postgres write ok", { id: row.id, name });
    fireAndForget("notion:createMinimalStudent", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.STUDENT } as any,
        properties: {
          이름: { title: [{ text: { content: name } }] },
          상태: { select: { name: "재원" } },
          등원일: { date: { start: todayKST() } },
          ...(school ? { 학교: { rich_text: [{ text: { content: school } }] } } : {}),
        } as any,
      });
      await pgSetNotionId("STUDENT", row.id, page.id);
      console.log("[postgres-primary] createMinimalStudent: notion mirror synced", { id: row.id, notionId: page.id });
    });
    return row.id;
  }

  const page = await notion.pages.create({
    parent: { data_source_id: DB.STUDENT } as any,
    properties: {
      이름: { title: [{ text: { content: name } }] },
      상태: { select: { name: "재원" } },
      등원일: { date: { start: todayKST() } },
      ...(school ? { 학교: { rich_text: [{ text: { content: school } }] } } : {}),
    } as any,
  });
  await dualWriteEntity("STUDENT", page);
  return page.id;
}

// Full 학생등록 form (행정) — unlike createMinimalStudent (auto-created from
// an AI 신규생문의 log with just a name), this captures everything staff
// enter up front: contact info, status, class assignment, tuition day, etc.
export async function createStudent(input: {
  name: string;
  school?: string;
  grade?: string;
  status: string;
  phone?: string;
  parentPhone?: string;
  registeredAt?: string;
  enrolledAt?: string;
  tuitionDay?: number;
  learningLevel?: string;
  classIds?: string[];
  memo?: string;
}): Promise<string> {
  // 대기생으로 등록하면서 등원일을 오늘 이전/오늘로 잡으면(예: 지난주부터
  // 다니기 시작한 학생을 뒤늦게 입력하는 경우), 굳이 대기생을 거쳤다가
  // 크론을 기다릴 필요 없이 바로 재원으로 저장한다.
  const effectiveStatus =
    input.status === "대기생" && input.enrolledAt && input.enrolledAt <= todayKST() ? "재원" : input.status;

  if (getDbProvider() === "postgres") {
    const row = await pgInsertRow("STUDENT", {
      name: input.name,
      status: effectiveStatus,
      school: input.school ?? null,
      grade: input.grade ?? null,
      phone: input.phone ?? null,
      guardian_phone: input.parentPhone ?? null,
      enrolled_on: input.registeredAt ?? null,
      attendance_started_on: input.enrolledAt ?? null,
      fee_day: input.tuitionDay ?? null,
      learning_level: input.learningLevel ?? null,
      class_notion_ids: input.classIds ?? [],
      memo: input.memo ?? null,
    });
    console.log("[postgres-primary] createStudent: postgres write ok", { id: row.id, name: input.name });
    fireAndForget("notion:createStudent", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.STUDENT } as any,
        properties: {
          이름: { title: [{ text: { content: input.name } }] },
          상태: { select: { name: effectiveStatus } },
          ...(input.school ? { 학교: { rich_text: [{ text: { content: input.school } }] } } : {}),
          ...(input.grade ? { 학년: { select: { name: input.grade } } } : {}),
          ...(input.phone ? { 연락처: { phone_number: input.phone } } : {}),
          ...(input.parentPhone ? { 학부모연락처: { phone_number: input.parentPhone } } : {}),
          ...(input.registeredAt ? { 등록일: { date: { start: input.registeredAt } } } : {}),
          ...(input.enrolledAt ? { 등원일: { date: { start: input.enrolledAt } } } : {}),
          ...(input.tuitionDay !== undefined ? { 회비일: { number: input.tuitionDay } } : {}),
          ...(input.learningLevel ? { 학습레벨: { rich_text: [{ text: { content: input.learningLevel } }] } } : {}),
          ...(input.classIds && input.classIds.length > 0
            ? { 소속반: { relation: input.classIds.map((id) => ({ id })) } }
            : {}),
          ...(input.memo ? { 메모: { rich_text: [{ text: { content: input.memo } }] } } : {}),
        } as any,
      });
      await pgSetNotionId("STUDENT", row.id, page.id);
      console.log("[postgres-primary] createStudent: notion mirror synced", { id: row.id, notionId: page.id });
    });
    return row.id;
  }

  const page = await notion.pages.create({
    parent: { data_source_id: DB.STUDENT } as any,
    properties: {
      이름: { title: [{ text: { content: input.name } }] },
      상태: { select: { name: effectiveStatus } },
      ...(input.school ? { 학교: { rich_text: [{ text: { content: input.school } }] } } : {}),
      ...(input.grade ? { 학년: { select: { name: input.grade } } } : {}),
      ...(input.phone ? { 연락처: { phone_number: input.phone } } : {}),
      ...(input.parentPhone ? { 학부모연락처: { phone_number: input.parentPhone } } : {}),
      ...(input.registeredAt ? { 등록일: { date: { start: input.registeredAt } } } : {}),
      ...(input.enrolledAt ? { 등원일: { date: { start: input.enrolledAt } } } : {}),
      ...(input.tuitionDay !== undefined ? { 회비일: { number: input.tuitionDay } } : {}),
      ...(input.learningLevel ? { 학습레벨: { rich_text: [{ text: { content: input.learningLevel } }] } } : {}),
      ...(input.classIds && input.classIds.length > 0
        ? { 소속반: { relation: input.classIds.map((id) => ({ id })) } }
        : {}),
      ...(input.memo ? { 메모: { rich_text: [{ text: { content: input.memo } }] } } : {}),
    } as any,
  });
  await dualWriteEntity("STUDENT", page);
  return page.id;
}

// Full-record edit for an existing student (학생등록 화면에서 검색으로 불러온
// 뒤 수정하는 경로) — createStudent와 달리 각 필드는 명시적으로 넘어온
// 것만 갱신하고, 빈 문자열/빈 배열도 "지운다"는 의미로 그대로 반영한다.
export async function updateStudentFull(
  studentId: string,
  input: {
    name?: string;
    school?: string;
    grade?: string;
    status?: string;
    phone?: string;
    parentPhone?: string;
    registeredAt?: string;
    enrolledAt?: string;
    tuitionDay?: number;
    learningLevel?: string;
    // Lv를 학년 기본값에서 벗어나게 직접 지정할 때만 넘긴다. null이면
    // override를 지워 다시 학년 기본값을 쓰게 한다(effectiveLevel 참고).
    levelOverride?: number | null;
    classIds?: string[];
    memo?: string;
  }
) {
  function buildProperties() {
    const properties: any = {};
    if (input.name) properties["이름"] = { title: [{ text: { content: input.name } }] };
    if (input.school !== undefined) properties["학교"] = { rich_text: [{ text: { content: input.school } }] };
    if (input.grade !== undefined) properties["학년"] = input.grade ? { select: { name: input.grade } } : { select: null };
    if (input.status) properties["상태"] = { select: { name: input.status } };
    if (input.phone !== undefined) properties["연락처"] = { phone_number: input.phone || null };
    if (input.parentPhone !== undefined) properties["학부모연락처"] = { phone_number: input.parentPhone || null };
    if (input.registeredAt !== undefined) {
      properties["등록일"] = input.registeredAt ? { date: { start: input.registeredAt } } : { date: null };
    }
    if (input.enrolledAt !== undefined) {
      properties["등원일"] = input.enrolledAt ? { date: { start: input.enrolledAt } } : { date: null };
    }
    if (input.tuitionDay !== undefined) properties["회비일"] = { number: input.tuitionDay };
    if (input.learningLevel !== undefined) {
      properties["학습레벨"] = { rich_text: [{ text: { content: input.learningLevel } }] };
    }
    if (input.levelOverride !== undefined) {
      properties["레벨Lv"] = { number: input.levelOverride };
    }
    if (input.classIds !== undefined) properties["소속반"] = { relation: input.classIds.map((id) => ({ id })) };
    if (input.memo !== undefined) properties["메모"] = { rich_text: [{ text: { content: input.memo } }] };
    return properties;
  }

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.name) patch.name = input.name;
    if (input.school !== undefined) patch.school = input.school;
    if (input.grade !== undefined) patch.grade = input.grade || null;
    if (input.status) patch.status = input.status;
    if (input.phone !== undefined) patch.phone = input.phone || null;
    if (input.parentPhone !== undefined) patch.guardian_phone = input.parentPhone || null;
    if (input.registeredAt !== undefined) patch.enrolled_on = input.registeredAt || null;
    if (input.enrolledAt !== undefined) patch.attendance_started_on = input.enrolledAt || null;
    if (input.tuitionDay !== undefined) patch.fee_day = input.tuitionDay;
    if (input.learningLevel !== undefined) patch.learning_level = input.learningLevel;
    if (input.levelOverride !== undefined) patch.level_lv = input.levelOverride;
    if (input.classIds !== undefined) patch.class_notion_ids = input.classIds;
    if (input.memo !== undefined) patch.memo = input.memo;
    await pgPatchByNotionId("STUDENT", studentId, patch);
    fireAndForget("notion:updateStudentFull", () => notion.pages.update({ page_id: studentId, properties: buildProperties() }));
    if (input.status === undefined) await autoPromoteFromEnrolledAt(studentId, input.enrolledAt);
    return;
  }

  const updated = await notion.pages.update({ page_id: studentId, properties: buildProperties() });
  await dualWriteEntity("STUDENT", updated);

  // status를 이 호출에서 명시적으로 같이 바꾸는 중이면(예: 관리자가 직접
  // 휴원/퇴원으로 바꾸는 경우) 그 판단을 그대로 존중하고 자동 승격을 하지
  // 않는다 — enrolledAt만 바뀌었을 때만(= 등원일 수정/반 이동 등) 대기생
  // 여부를 확인해 자동 전환한다.
  if (input.status === undefined) {
    await autoPromoteFromEnrolledAt(studentId, input.enrolledAt);
  }
}

// 대기생을 등원일에 맞춰 자동으로 재원 전환 — 매일 새벽 크론(app/api/cron/
// promote-waitlist)이 호출한다. "신입생" 표시는 별도 상태값이 아니라
// StudentTable의 isNew 배지(등원일 기준 30일 이내)가 맡고 있으므로, 여기서는
// 상태만 재원으로 바꿔주면 등원일 당일부터 그 배지가 자동으로 함께 뜬다.
export async function promoteWaitlistedStudents(today: string): Promise<{ id: string; name: string }[]> {
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("STUDENT", `status=eq.${encodeURIComponent("대기생")}&attendance_started_on=lte.${today}&attendance_started_on=not.is.null`);
    const targets = rows.filter(pgNotArchived);
    const promoted: { id: string; name: string }[] = [];
    for (const row of targets) {
      const id = (row.notion_id as string | null) ?? (row.id as string);
      await pgPatchByNotionId("STUDENT", id, { status: "재원" });
      fireAndForget("notion:promoteWaitlistedStudents", async () => {
        const updated = await notion.pages.update({ page_id: id, properties: { 상태: { select: { name: "재원" } } } as any });
        await dualWriteEntity("STUDENT", updated);
      });
      promoted.push({ id, name: (row.name as string) ?? "" });
    }
    return promoted;
  }
  const results = await queryAllPages({
    data_source_id: DB.STUDENT,
    filter: {
      and: [
        { property: "상태", select: { equals: "대기생" } },
        { property: "등원일", date: { on_or_before: today } },
        { property: "등원일", date: { is_not_empty: true } },
      ],
    },
  });
  const promoted: { id: string; name: string }[] = [];
  for (const p of results as any[]) {
    const updated = await notion.pages.update({ page_id: p.id, properties: { 상태: { select: { name: "재원" } } } as any });
    await dualWriteEntity("STUDENT", updated);
    promoted.push({ id: p.id, name: getTitle(p, "이름") });
  }
  return promoted;
}

// 학생등록 시 동명이인 중복 등록을 막는 데 쓴다 — 이름이 정확히 같은 학생이
// 이미 있는지(재원/퇴원 등 상태와 무관하게) 확인한다.
// Postgres에 이미 학생 전체가 실시간 미러링돼 있으므로(dual-write), 이
// dedup 체크는 Notion 없이도 항상 정확하다 — Notion 장애/토큰만료 중에도
// "동명이인 중복 등록" 판단이 계속 동작해야 하는 안전 관련 체크라 provider
// 분기 없이 Postgres 설정이 있으면 항상 Postgres로 확인한다(설정이 없는
// 로컬/구 배포에서만 Notion으로 폴백).
export async function findStudentByName(name: string): Promise<{ id: string; name: string } | null> {
  if (branchCode()) {
    try {
      const row = await pgFindByExactColumn("STUDENT", "name", name);
      if (row) return { id: (row.notion_id as string | null) ?? (row.id as string), name: row.name as string };
      return null;
    } catch (err) {
      console.error("findStudentByName: postgres lookup failed, falling back to Notion", err instanceof Error ? err.message : String(err));
    }
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.STUDENT,
    filter: { property: "이름", title: { equals: name } },
    page_size: 1,
  });
  const page = res.results[0] as any;
  return page ? { id: page.id, name: getTitle(page, "이름") } : null;
}

export async function findStaffIdByName(name: string): Promise<string | null> {
  if (branchCode()) {
    try {
      const row = await pgFindByExactColumn("STAFF", "name", name);
      // notion_id가 아직 없는(postgres-primary로 막 만들어진, 미러 대기 중인)
      // 직원도 이름으로 찾아져야 한다 — 다른 모든 postgres read와 동일한
      // displayId 규약(staff.md PART 10/16에서 tasks/manuals가 겪은 것과
      // 같은 종류의 버그, 여기서 선제적으로 수정, PART 17).
      if (row) return (row.notion_id as string | null) ?? (row.id as string);
      return null;
    } catch (err) {
      console.error("findStaffIdByName: postgres lookup failed, falling back to Notion", err instanceof Error ? err.message : String(err));
    }
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.STAFF,
    filter: { property: "이름", title: { equals: name } },
    page_size: 1,
  });
  return (res.results[0] as any)?.id ?? null;
}

export async function createScheduleEntry(input: {
  type: "보강" | "재시" | "신입생상담" | "레벨체크" | "클리닉";
  studentId: string | null;
  date: string;
  time: string;
  note: string;
  ownerName?: string;
}) {
  const ownerId = input.ownerName ? await findStaffIdByName(input.ownerName) : null;

  if (getDbProvider() === "postgres") {
    const [studentRow, ownerPgId] = await Promise.all([
      input.studentId ? pgGetByNotionId("STUDENT", input.studentId) : Promise.resolve(null),
      pgResolveRelationId("STAFF", ownerId),
    ]);
    const studentName = (studentRow?.name as string | undefined) ?? "";
    const title = `${input.type}${studentName ? " - " + studentName : ""}`;
    const row = await pgInsertRow("TODO", {
      title,
      type: input.type,
      student_notion_ids: input.studentId ? [input.studentId] : [],
      staff_notion_ids: ownerId ? [ownerId] : [],
      staff_id: ownerPgId,
      due_date: input.date,
      time_text: input.time,
      memo: input.note || null,
      complete: false,
      priority: "보통",
    });
    fireAndForget("notion:createScheduleEntry", async () => {
      const created = await notion.pages.create({
        parent: { data_source_id: DB.TODO } as any,
        properties: {
          제목: { title: [{ text: { content: title } }] },
          유형: { select: { name: input.type } },
          ...(input.studentId ? { 관련학생: { relation: [{ id: input.studentId }] } } : {}),
          ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
          예정일: { date: { start: input.date } },
          시간: { rich_text: [{ text: { content: input.time } }] },
          ...(input.note ? { 메모: { rich_text: [{ text: { content: input.note } }] } } : {}),
          완료여부: { checkbox: false },
          우선순위: { select: { name: "보통" } },
        } as any,
      });
      await pgSetNotionId("TODO", row.id, created.id);
    });
    return;
  }

  const studentName = input.studentId
    ? getTitle((await notion.pages.retrieve({ page_id: input.studentId })) as any, "이름")
    : "";
  const created = await notion.pages.create({
    parent: { data_source_id: DB.TODO } as any,
    properties: {
      제목: { title: [{ text: { content: `${input.type}${studentName ? " - " + studentName : ""}` } }] },
      유형: { select: { name: input.type } },
      ...(input.studentId ? { 관련학생: { relation: [{ id: input.studentId }] } } : {}),
      ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
      예정일: { date: { start: input.date } },
      시간: { rich_text: [{ text: { content: input.time } }] },
      ...(input.note ? { 메모: { rich_text: [{ text: { content: input.note } }] } } : {}),
      완료여부: { checkbox: false },
      우선순위: { select: { name: "보통" } },
    } as any,
  });
  await dualWriteEntity("TODO", created);
}

export async function completeScheduleEntry(id: string) {
  if (getDbProvider() === "postgres") {
    await pgPatchByNotionId("TODO", id, { complete: true });
    fireAndForget("notion:completeScheduleEntry", () =>
      notion.pages.update({ page_id: id, properties: { 완료여부: { checkbox: true } } as any })
    );
    return;
  }
  const updated = await notion.pages.update({
    page_id: id,
    properties: { 완료여부: { checkbox: true } } as any,
  });
  await dualWriteEntity("TODO", updated);
}

export async function updateScheduleEntry(
  id: string,
  input: { date?: string; time?: string; ownerName?: string; note?: string; title?: string }
) {
  let ownerId: string | null | undefined;
  if (input.ownerName !== undefined) {
    ownerId = input.ownerName ? await findStaffIdByName(input.ownerName) : null;
    if (input.ownerName && !ownerId) {
      throw new Error(`"${input.ownerName}" 이름을 직원 목록에서 찾을 수 없습니다. 검색 결과에서 선택해주세요.`);
    }
  }

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.date) patch.due_date = input.date;
    if (input.time !== undefined) patch.time_text = input.time;
    if (input.note !== undefined) patch.memo = input.note;
    if (input.title !== undefined) patch.title = input.title;
    if (ownerId !== undefined) {
      patch.staff_notion_ids = ownerId ? [ownerId] : [];
      patch.staff_id = await pgResolveRelationId("STAFF", ownerId);
    }
    await pgPatchByNotionId("TODO", id, patch);
    fireAndForget("notion:updateScheduleEntry", () => {
      const properties: any = {};
      if (input.date) properties["예정일"] = { date: { start: input.date } };
      if (input.time !== undefined) properties["시간"] = { rich_text: [{ text: { content: input.time } }] };
      if (input.note !== undefined) properties["메모"] = { rich_text: [{ text: { content: input.note } }] };
      if (input.title !== undefined) properties["제목"] = { title: [{ text: { content: input.title } }] };
      if (ownerId !== undefined) properties["담당자"] = { relation: ownerId ? [{ id: ownerId }] : [] };
      return notion.pages.update({ page_id: id, properties });
    });
    return;
  }

  const properties: any = {};
  if (input.date) properties["예정일"] = { date: { start: input.date } };
  if (input.time !== undefined) properties["시간"] = { rich_text: [{ text: { content: input.time } }] };
  if (input.note !== undefined) properties["메모"] = { rich_text: [{ text: { content: input.note } }] };
  if (input.title !== undefined) properties["제목"] = { title: [{ text: { content: input.title } }] };
  if (ownerId !== undefined) properties["담당자"] = { relation: ownerId ? [{ id: ownerId }] : [] };
  const updated = await notion.pages.update({ page_id: id, properties });
  await dualWriteEntity("TODO", updated);
}

// 학생별 전체기록(StudentHistoryModal)에서 보강/조치사항/복습 이력을 지울 때
// 쓰인다 — 삭제는 원장만 가능(권한 확인은 라우트에서).
// 조치사항(DB⑱) 이력 하나를 지울 때, 그게 학생 마스터(DB②)의 "현재 조치"
// 상태와 같은 내용이면("오늘의 일정 > 학습레벨/조치사항"에 그대로 뜨는 값)
// 그 현재상태도 같이 비워서 두 화면이 따로 놀지 않게 한다. 다른 유형
// (보강/복습)은 이 매칭 대상이 아니라 그냥 지운다.
async function clearStudentActionIfMatches(studentId: string, content: string) {
  if (getDbProvider() === "postgres") {
    const studentRow = await pgGetByNotionId("STUDENT", studentId);
    if ((studentRow?.action as string | null) === content) {
      await pgPatchByNotionId("STUDENT", studentId, { action: null, action_assignee_text: null, action_alarm_on: null });
      fireAndForget("notion:clearStudentAction", () =>
        notion.pages.update({
          page_id: studentId,
          properties: { 조치: { rich_text: [] }, 조치담당자: { rich_text: [] }, 조치알람일: { date: null } },
        })
      );
    }
    return;
  }
  const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
  if (getRichText(studentPage, "조치") === content) {
    const updatedStudent = await notion.pages.update({
      page_id: studentId,
      properties: { 조치: { rich_text: [] }, 조치담당자: { rich_text: [] }, 조치알람일: { date: null } },
    });
    await dualWriteEntity("STUDENT", updatedStudent);
  }
}

export async function deleteScheduleEntry(id: string) {
  if (getDbProvider() === "postgres") {
    const taskRow = await pgGetByNotionId("TODO", id);
    if (taskRow && taskRow.type === "조치사항") {
      const content = taskRow.title as string | null;
      const studentId = (taskRow.student_notion_ids as string[] | null)?.[0];
      if (studentId && content) await clearStudentActionIfMatches(studentId, content);
    }
    await pgArchiveByNotionId("TODO", id);
    fireAndForget("notion:deleteScheduleEntry", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const page: any = await notion.pages.retrieve({ page_id: id });
  if (getSelect(page, "유형") === "조치사항") {
    const content = getTitle(page, "제목");
    const studentId = getRelationIds(page, "관련학생")[0];
    if (studentId && content) await clearStudentActionIfMatches(studentId, content);
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("TODO", archived);
}

// "오늘의 일정 > 학습레벨/조치사항"에서 알람을 지울 때 — 학생 마스터의
// 현재상태를 비우고, 같은 내용으로 남아있는 DB⑱ 조치사항 이력도 함께
// archive해 전체기록의 "조치사항 이력"에 죽은 기록이 남지 않게 한다.
export async function deleteStudentActionAlarm(studentId: string) {
  if (getDbProvider() === "postgres") {
    const studentRow = await pgGetByNotionId("STUDENT", studentId);
    const currentAction = (studentRow?.action as string | null) ?? "";
    await pgPatchByNotionId("STUDENT", studentId, { action: null, action_assignee_text: null, action_alarm_on: null });
    fireAndForget("notion:deleteStudentActionAlarm:student", () =>
      notion.pages.update({
        page_id: studentId,
        properties: { 조치: { rich_text: [] }, 조치담당자: { rich_text: [] }, 조치알람일: { date: null } },
      })
    );
    if (currentAction) {
      const matches = await pgQueryRaw(
        "TODO",
        `type=eq.${encodeURIComponent("조치사항")}&title=eq.${encodeURIComponent(currentAction)}&student_notion_ids=cs.{${encodeURIComponent(studentId)}}`
      );
      await Promise.all(
        matches.map(async (m) => {
          const notionId = m.notion_id as string | null;
          if (!notionId) return;
          await pgArchiveByNotionId("TODO", notionId);
          fireAndForget("notion:deleteStudentActionAlarm:task", () => notion.pages.update({ page_id: notionId, archived: true }));
        })
      );
    }
    return;
  }
  const studentPage: any = await notion.pages.retrieve({ page_id: studentId });
  const currentAction = getRichText(studentPage, "조치");
  const updatedStudent = await notion.pages.update({
    page_id: studentId,
    properties: { 조치: { rich_text: [] }, 조치담당자: { rich_text: [] }, 조치알람일: { date: null } },
  });
  await dualWriteEntity("STUDENT", updatedStudent);
  if (currentAction) {
    const matches = await queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "조치사항" } },
          { property: "관련학생", relation: { contains: studentId } },
          { property: "제목", title: { equals: currentAction } },
        ],
      },
    });
    await Promise.all(
      matches.map(async (m: any) => {
        const archived = await notion.pages.update({ page_id: m.id, archived: true });
        await dualWriteEntity("TODO", archived);
      })
    );
  }
}

// DB⑥ 일별기록의 학생별 행 하나를 지운다. 반 전체 진도(반별진도원본)는
// 건드리지 않으므로 같은 반 다른 학생의 기록에는 영향이 없다 — 삭제는
// 원장만 가능(권한 확인은 라우트에서).
export async function deleteDailyRecordEntry(id: string) {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("DAILY_RECORD", id);
    fireAndForget("notion:deleteDailyRecordEntry", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("DAILY_RECORD", archived);
}

// ---- 조교 클리닉 (DB⑮) ----
// 조교는 정규수업이 아니라 강사를 도와 학생을 1:1~1:다수로 코칭하는 "클리닉"
// 시간을 운영한다. 이 섹션은 그 세션 기록(누구를, 무엇을, 다음엔 뭘 준비할지)과
// 조교 개인의 "오늘 할 일 / 다음 준비사항" 브리핑, 담당강사의 점검 기능을 담당한다.

function notionCreateClinicRecord(input: { assistantId: string; studentIds: string[]; teacherId?: string; date: string; content: string; nextPrep: string; relatedTaskId?: string }, title: string) {
  return notion.pages.create({
    parent: { data_source_id: DB.CLINIC } as any,
    properties: {
      제목: { title: [{ text: { content: title } }] },
      조교: { relation: [{ id: input.assistantId }] },
      ...(input.studentIds.length > 0 ? { 담당학생: { relation: input.studentIds.map((id) => ({ id })) } } : {}),
      ...(input.teacherId ? { 담당강사: { relation: [{ id: input.teacherId }] } } : {}),
      ...(input.relatedTaskId ? { 관련업무: { relation: [{ id: input.relatedTaskId }] } } : {}),
      날짜: { date: { start: input.date } },
      진행내용: { rich_text: [{ text: { content: input.content } }] },
      ...(input.nextPrep ? { 다음준비사항: { rich_text: [{ text: { content: input.nextPrep } }] } } : {}),
      확인완료: { checkbox: false },
    } as any,
  });
}

export async function createClinicRecord(input: {
  assistantId: string;
  studentIds: string[];
  teacherId?: string;
  date: string;
  content: string;
  nextPrep: string;
  relatedTaskId?: string;
}) {
  if (getDbProvider() === "postgres") {
    const [assistantRow, studentPgIds, teacherPgId, taskPgId] = await Promise.all([
      pgGetByNotionId("STAFF", input.assistantId),
      Promise.all(input.studentIds.map((id) => pgResolveRelationId("STUDENT", id))),
      input.teacherId ? pgResolveRelationId("STAFF", input.teacherId) : Promise.resolve(null),
      input.relatedTaskId ? pgResolveRelationId("TODO", input.relatedTaskId) : Promise.resolve(null),
    ]);
    const assistantName = (assistantRow?.name as string | undefined) ?? "-";
    // 담당학생 이름 표시는 studentNameMap()(Notion 재조회) 대신, 이미
    // pgResolveRelationId로 조회한 각 학생 postgres 행을 재사용하지 않고
    // notion_id -> name을 postgres에서 한 번에 읽어 온다.
    const names = await pgStudentNameMap();
    const studentNamesJoined = input.studentIds.map((id) => names.get(id) ?? "-").join(", ");
    const title = `${assistantName} 클리닉 ${input.date}${studentNamesJoined ? " - " + studentNamesJoined : ""}`;
    const row = await pgInsertRow("CLINIC", {
      title,
      assistant_id: assistantPgIdOrNull(assistantRow),
      assistant_notion_ids: [input.assistantId],
      student_ids: studentPgIds.filter((v): v is string => !!v),
      student_notion_ids: input.studentIds,
      teacher_id: teacherPgId,
      teacher_notion_ids: input.teacherId ? [input.teacherId] : [],
      task_id: taskPgId,
      task_notion_ids: input.relatedTaskId ? [input.relatedTaskId] : [],
      record_date: input.date,
      content: input.content,
      next_preparation: input.nextPrep || null,
      confirmed: false,
    });
    fireAndForget("notion:createClinicRecord", async () => {
      const created = await notionCreateClinicRecord(input, title);
      await pgSetNotionId("CLINIC", row.id, created.id);
    });
  } else {
    const [assistantPage, names] = await Promise.all([
      notion.pages.retrieve({ page_id: input.assistantId }),
      studentNameMap(),
    ]);
    const assistantName = getTitle(assistantPage as any, "이름");
    const studentNamesJoined = input.studentIds.map((id) => names.get(id) ?? "-").join(", ");
    const title = `${assistantName} 클리닉 ${input.date}${studentNamesJoined ? " - " + studentNamesJoined : ""}`;
    const created = await notion.pages.create({
      parent: { data_source_id: DB.CLINIC } as any,
      properties: {
        제목: { title: [{ text: { content: title } }] },
        조교: { relation: [{ id: input.assistantId }] },
        ...(input.studentIds.length > 0 ? { 담당학생: { relation: input.studentIds.map((id) => ({ id })) } } : {}),
        ...(input.teacherId ? { 담당강사: { relation: [{ id: input.teacherId }] } } : {}),
        ...(input.relatedTaskId ? { 관련업무: { relation: [{ id: input.relatedTaskId }] } } : {}),
        날짜: { date: { start: input.date } },
        진행내용: { rich_text: [{ text: { content: input.content } }] },
        ...(input.nextPrep ? { 다음준비사항: { rich_text: [{ text: { content: input.nextPrep } }] } } : {}),
        확인완료: { checkbox: false },
      } as any,
    });
    await dualWriteEntity("CLINIC", created);
  }
  // 지시받은 할일을 보고로 연결했으면, 지시자가 "완료여부"만 보고도 이행됐다는
  // 걸 바로 알 수 있게 그 할일을 자동으로 완료 처리한다. 지시사항(메모)
  // 자체는 건드리지 않는다 — 원본이 남아 있어야 지시-보고 비교가 가능하다.
  if (input.relatedTaskId) {
    await completeScheduleEntry(input.relatedTaskId);
  }
}

function assistantPgIdOrNull(row: Record<string, unknown> | null): string | null {
  return (row?.id as string | undefined) ?? null;
}

function notionUpdateClinicRecord(id: string, input: { checked?: boolean; content?: string; nextPrep?: string }) {
  const properties: any = {};
  if (input.checked !== undefined) properties["확인완료"] = { checkbox: input.checked };
  if (input.content !== undefined) properties["진행내용"] = { rich_text: [{ text: { content: input.content } }] };
  if (input.nextPrep !== undefined) properties["다음준비사항"] = { rich_text: [{ text: { content: input.nextPrep } }] };
  return notion.pages.update({ page_id: id, properties });
}

export async function updateClinicRecord(
  id: string,
  input: { checked?: boolean; content?: string; nextPrep?: string }
) {
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.checked !== undefined) patch.confirmed = input.checked;
    if (input.content !== undefined) patch.content = input.content;
    if (input.nextPrep !== undefined) patch.next_preparation = input.nextPrep;
    await pgPatchByNotionId("CLINIC", id, patch);
    fireAndForget("notion:updateClinicRecord", () => notionUpdateClinicRecord(id, input));
    return;
  }
  const updated = await notionUpdateClinicRecord(id, input);
  await dualWriteEntity("CLINIC", updated);
}

export async function deleteClinicRecord(id: string) {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("CLINIC", id);
    fireAndForget("notion:deleteClinicRecord", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("CLINIC", archived);
}

// "출근했을 때 오늘 뭘 해야 하는지" — 담당자(조교)로 지정된 오늘자 할일.
// "다음 준비사항" — 본인이 직전 클리닉 기록에 남긴 다음준비사항을 학생별로
// 최신 것만 모아서 보여준다(같은 학생을 여러 번 봤으면 가장 최근 메모만 유효).
export async function getAssistantBrief(assistantId: string, date: string) {
  const [todayTodos, recentClinicRecords, names, classes] = await Promise.all([
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "담당자", relation: { contains: assistantId } },
          { property: "예정일", date: { equals: date } },
        ],
      },
    }),
    getDbProvider() === "postgres"
      ? pgQueryRaw("CLINIC", `assistant_notion_ids=cs.{${encodeURIComponent(assistantId)}}`).then((rows) =>
          rows
            .filter((r) => (r.source_payload as { archived?: boolean } | null)?.archived !== true)
            .sort((a, b) => ((b.created_at as string) ?? "").localeCompare((a.created_at as string) ?? ""))
        )
      : queryAllPages({
          data_source_id: DB.CLINIC,
          filter: { property: "조교", relation: { contains: assistantId } },
          sorts: [{ timestamp: "created_time", direction: "descending" }],
        }),
    studentNameMap(),
    listClasses(),
  ]);

  const myClasses = classes
    .filter((c) => c.assistantIds.includes(assistantId))
    .map((c) => ({
      id: c.id,
      name: stripClassSuffix(c.name),
      students: c.studentIds.map((id) => ({ id, name: names.get(id) ?? "-" })),
    }));

  const todayTasks = todayTodos
    .map((p: any) => ({
      id: p.id,
      title: getTitle(p, "제목"),
      type: getSelect(p, "유형"),
      time: getRichText(p, "시간"),
      studentId: getRelationIds(p, "관련학생")[0] ?? null,
      studentName: firstRelationName(p, "관련학생", names),
      memo: getRichText(p, "메모"),
      done: getCheckbox(p, "완료여부"),
    }))
    .sort((a, b) => (a.time || "").localeCompare(b.time || ""));

  const isPostgres = getDbProvider() === "postgres";
  const prepByStudent = new Map<string, { studentName: string; date: string | null; content: string }>();
  for (const p of recentClinicRecords as any[]) {
    const nextPrep = isPostgres ? ((p.next_preparation as string | null) ?? "") : getRichText(p, "다음준비사항");
    if (!nextPrep) continue;
    const recordDate = isPostgres ? ((p.record_date as string | null) ?? null) : getDate(p, "날짜");
    const studentIds: string[] = isPostgres ? (p.student_notion_ids as string[]) ?? [] : getRelationIds(p, "담당학생");
    for (const sid of studentIds) {
      if (prepByStudent.has(sid)) continue; // sorted desc, so first hit per student is the latest
      prepByStudent.set(sid, { studentName: names.get(sid) ?? "-", date: recordDate, content: nextPrep });
    }
  }

  return {
    todayTasks,
    upcomingPrep: Array.from(prepByStudent.values()),
    myClasses,
    recentClinic: recentClinicRecords.slice(0, 5).map((p: any) => ({
      id: p.id,
      date: getDate(p, "날짜"),
      studentNames: getRelationIds(p, "담당학생").map((id) => names.get(id) ?? "-"),
      content: getRichText(p, "진행내용"),
      nextPrep: getRichText(p, "다음준비사항"),
    })),
  };
}

// 조교 본인의 클리닉 기록을 날짜로 검색 — getAssistantBrief의 "최근 5건"에는
// 없는 지나간 날짜의 기록도 조교 스스로 찾아서 고칠 수 있게 한다.
export async function getAssistantClinicRecordsByDate(assistantId: string, date: string) {
  if (getDbProvider() === "postgres") {
    const [names, staffMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap()]);
    return pgGetAssistantClinicRecordsByDate(assistantId, date, names, staffMap);
  }
  const [records, names] = await Promise.all([
    queryAllPages({
      data_source_id: DB.CLINIC,
      filter: {
        and: [
          { property: "조교", relation: { contains: assistantId } },
          { property: "날짜", date: { equals: date } },
        ],
      },
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    }),
    studentNameMap(),
  ]);
  return records.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    studentNames: getRelationIds(p, "담당학생").map((id) => names.get(id) ?? "-"),
    content: getRichText(p, "진행내용"),
    nextPrep: getRichText(p, "다음준비사항"),
  }));
}

// 원장 대시보드 "조교 클리닉" 카드용 — 특정 날짜에 조교들이 실제로 작성한
// 클리닉 기록(진행내용/다음준비사항)을 전체 조교 대상으로 조회한다.
// getAssistantClinicRecordsByDate와 달리 조교 한 명으로 필터하지 않고,
// getRecentClinicRecords와 달리 날짜로 걸러서 전체 이력을 다 훑지 않는다.
export async function getClinicRecordsByDate(date: string) {
  if (getDbProvider() === "postgres") {
    const [names, staffMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap()]);
    return pgGetClinicRecordsByDate(date, names, staffMap);
  }
  const [records, staffMap, names] = await Promise.all([
    queryAllPages({
      data_source_id: DB.CLINIC,
      filter: { property: "날짜", date: { equals: date } },
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    }),
    staffNameMap(),
    studentNameMap(),
  ]);
  return records.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    assistantName: firstRelationName(p, "조교", staffMap),
    studentNames: getRelationIds(p, "담당학생").map((id) => names.get(id) ?? "-"),
    content: getRichText(p, "진행내용"),
    nextPrep: getRichText(p, "다음준비사항"),
    checked: getCheckbox(p, "확인완료"),
  }));
}

// 담당강사/원장/행정이 조교들의 클리닉 활동 전체를 훑어보고 확인 체크하는 용도.
export async function getRecentClinicRecords() {
  if (getDbProvider() === "postgres") {
    const [names, staffMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap()]);
    return pgGetRecentClinicRecords(names, staffMap);
  }
  const [results, staffMap, studentNames] = await Promise.all([
    queryAllPages({
      data_source_id: DB.CLINIC,
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    }),
    staffNameMap(),
    studentNameMap(),
  ]);
  return results.map((p: any) => ({
    id: p.id,
    date: getDate(p, "날짜"),
    assistantName: firstRelationName(p, "조교", staffMap),
    teacherName: firstRelationName(p, "담당강사", staffMap),
    studentNames: getRelationIds(p, "담당학생").map((id) => studentNames.get(id) ?? "-"),
    content: getRichText(p, "진행내용"),
    nextPrep: getRichText(p, "다음준비사항"),
    checked: getCheckbox(p, "확인완료"),
  }));
}

// 강사/원장/행정이 "내가 지시한 클리닉이 실제로 이행됐는지"를 확인하는 뷰.
// DB⑱할일관리(유형=클리닉)의 지시사항(메모)은 조교가 덮어쓰지 않으므로 그대로
// 유지되고, 조교가 "클리닉 기록 작성"에서 이 할일과 연결해 남긴 보고는
// DUAL relation의 역방향 프로퍼티("클리닉보고")로 같은 페이지에서 바로 읽힌다.
export async function getClinicCompliance(sinceDays = 14) {
  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("TODO", `type=eq.${encodeURIComponent("클리닉")}&due_date=gte.${since}`);
    const tasks = rows.filter(pgNotArchived).sort((a, b) => ((b.due_date as string) ?? "").localeCompare((a.due_date as string) ?? ""));
    const reportIds = Array.from(
      new Set(tasks.map((r) => (r.clinic_report_notion_ids as string[] | undefined)?.[0]).filter((v): v is string => !!v))
    );
    const [names, staffMap, reportRows] = await Promise.all([
      studentNameMap(),
      pgStaffNameMap(),
      reportIds.length > 0
        ? pgQueryRaw("CLINIC", `or=(${reportIds.map((id) => `notion_id.eq.${encodeURIComponent(id)},id.eq.${encodeURIComponent(id)}`).join(",")})`)
        : Promise.resolve([]),
    ]);
    const reportById = new Map<string, { content: string; nextPrep: string }>();
    for (const r of reportRows) {
      const val = { content: (r.content as string) ?? "", nextPrep: (r.next_preparation as string) ?? "" };
      if (r.notion_id) reportById.set(r.notion_id as string, val);
      if (r.id) reportById.set(r.id as string, val);
    }
    const today = todayKST();
    return tasks.map((r) => {
      const studentId = (r.student_notion_ids as string[] | undefined)?.[0];
      const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
      const reportId = (r.clinic_report_notion_ids as string[] | undefined)?.[0];
      const date = (r.due_date as string | null) ?? null;
      const done = !!r.complete;
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        date,
        studentName: studentId ? names.get(studentId) ?? "-" : "-",
        assistant: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
        instruction: (r.memo as string) ?? "",
        done,
        report: reportId ? reportById.get(reportId) ?? null : null,
        overdue: !done && !!date && date < today,
      };
    });
  }
  const tasks = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "유형", select: { equals: "클리닉" } },
        { property: "예정일", date: { on_or_after: since } },
      ],
    },
    sorts: [{ property: "예정일", direction: "descending" }],
  });
  const reportIds = Array.from(
    new Set(tasks.flatMap((p: any) => getRelationIds(p, "클리닉보고")))
  );
  const [names, staffMap, reportPages] = await Promise.all([
    studentNameMap(),
    staffNameMap(),
    Promise.all(reportIds.map((id) => notion.pages.retrieve({ page_id: id }))),
  ]);
  const reportById = new Map(
    reportPages.map((p: any) => [
      p.id,
      { content: getRichText(p, "진행내용"), nextPrep: getRichText(p, "다음준비사항") },
    ])
  );
  const today = todayKST();
  return tasks.map((p: any) => {
    const studentId = getRelationIds(p, "관련학생")[0];
    const ownerId = getRelationIds(p, "담당자")[0];
    const reportId = getRelationIds(p, "클리닉보고")[0];
    const date = getDate(p, "예정일");
    const done = getCheckbox(p, "완료여부");
    return {
      id: p.id,
      date,
      studentName: studentId ? names.get(studentId) ?? "-" : "-",
      assistant: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
      instruction: getRichText(p, "메모"),
      done,
      report: reportId ? reportById.get(reportId) ?? null : null,
      overdue: !done && !!date && date < today,
    };
  });
}

// "누락된 학생관리" 파악용 — 재원생 중 최근 N일간 클리닉 케어(자율 기록
// DB⑮ 또는 지시받아 완료한 DB⑱ 클리닉)가 전혀 없는 학생을 찾는다. 미이행
// 지시(getClinicCompliance의 overdue)는 "지시했는데 안 함"이고, 이건 그보다
// 넓은 "아예 아무도 이 학생을 안 챙겼다"를 잡기 위한 것이라 별도로 둔다.
// 출결/과제/상담 등 클리닉 이외의 케어는 범위 밖 — 필요하면 추후 확장.
export async function getClinicCoverageGaps(sinceDays = 14) {
  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (getDbProvider() === "postgres") {
    const [studentRows, recentClinicRows, recentTaskRows, classById] = await Promise.all([
      pgQueryRaw("STUDENT", `status=eq.${encodeURIComponent("재원")}`),
      pgQueryRaw("CLINIC", `record_date=gte.${since}`),
      pgQueryRaw("TODO", `type=eq.${encodeURIComponent("클리닉")}&complete=eq.true&due_date=gte.${since}`),
      classNamePgMap(),
    ]);
    const coveredIds = new Set<string>();
    for (const r of recentClinicRows.filter(pgNotArchived)) {
      for (const id of (r.student_notion_ids as string[] | undefined) ?? []) coveredIds.add(id);
    }
    for (const r of recentTaskRows.filter(pgNotArchived)) {
      for (const id of (r.student_notion_ids as string[] | undefined) ?? []) coveredIds.add(id);
    }
    return studentRows
      .filter(pgNotArchived)
      .map((r) => ({
        id: (r.notion_id as string | null) ?? (r.id as string),
        name: (r.name as string) ?? "",
        school: (r.school as string) ?? "",
        grade: (r.grade as string | null) ?? null,
        classNames: ((r.class_notion_ids as string[] | undefined) ?? []).map((id) => classById.get(id) ?? "알수없음"),
      }))
      .filter((s) => !coveredIds.has(s.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const [activeStudents, recentRecords, recentTasks, classById] = await Promise.all([
    queryAllPages({
      data_source_id: DB.STUDENT,
      filter: { property: "상태", select: { equals: "재원" } },
    }),
    queryAllPages({
      data_source_id: DB.CLINIC,
      filter: { property: "날짜", date: { on_or_after: since } },
    }),
    queryAllPages({
      data_source_id: DB.TODO,
      filter: {
        and: [
          { property: "유형", select: { equals: "클리닉" } },
          { property: "완료여부", checkbox: { equals: true } },
          { property: "예정일", date: { on_or_after: since } },
        ],
      },
    }),
    classNameMap(),
  ]);

  const coveredIds = new Set<string>();
  for (const p of recentRecords as any[]) {
    for (const id of getRelationIds(p, "담당학생")) coveredIds.add(id);
  }
  for (const p of recentTasks as any[]) {
    for (const id of getRelationIds(p, "관련학생")) coveredIds.add(id);
  }

  return activeStudents
    .map((p: any) => ({
      id: p.id,
      name: getTitle(p, "이름"),
      school: getRichText(p, "학교"),
      grade: getSelect(p, "학년"),
      classNames: getRelationIds(p, "소속반").map((id) => classById.get(id) ?? "알수없음"),
    }))
    .filter((s) => !coveredIds.has(s.id))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function notionCreateCounseling(input: { studentId: string; counselor: string; date: string; transcript: string; summary: string; followUp: string; enteredBy?: string }, studentName: string) {
  return notion.pages.create({
    parent: { data_source_id: DB.COUNSELING } as any,
    properties: {
      제목: { title: [{ text: { content: `${studentName} 상담일지` } }] },
      학생: { relation: [{ id: input.studentId }] },
      날짜: { date: { start: input.date } },
      상담자: { rich_text: [{ text: { content: input.counselor } }] },
      전사내용: { rich_text: [{ text: { content: input.transcript } }] },
      상담내용: { rich_text: [{ text: { content: input.summary } }] },
      후속조치: { rich_text: [{ text: { content: input.followUp } }] },
      ...(input.enteredBy ? { 입력자: { rich_text: [{ text: { content: input.enteredBy } }] } } : {}),
    } as any,
  });
}

export async function createCounselingEntry(input: {
  studentId: string;
  counselor: string;
  date: string;
  transcript: string;
  summary: string;
  followUp: string;
  enteredBy?: string;
}) {
  if (getDbProvider() === "postgres") {
    const [studentRow, studentPgId] = await Promise.all([
      pgGetByNotionId("STUDENT", input.studentId),
      pgResolveRelationId("STUDENT", input.studentId),
    ]);
    const studentName = (studentRow?.name as string | undefined) ?? "-";
    const row = await pgInsertRow("COUNSELING", {
      title: `${studentName} 상담일지`,
      student_notion_ids: [input.studentId],
      student_id: studentPgId,
      record_date: input.date,
      counselor: input.counselor,
      transcript: input.transcript,
      content: input.summary,
      follow_up: input.followUp,
      entered_by: input.enteredBy ?? null,
    });
    fireAndForget("notion:createCounselingEntry", async () => {
      const created = await notionCreateCounseling(input, studentName);
      await pgSetNotionId("COUNSELING", row.id, created.id);
    });
    return;
  }
  const studentName = getTitle((await notion.pages.retrieve({ page_id: input.studentId })) as any, "이름");
  const created = await notionCreateCounseling(input, studentName);
  await dualWriteEntity("COUNSELING", created);
}

// ---- 교재·시험자료 제작관리 (DB⑥) ----
// 교사가 요청 → 담당자가 작업률/원본파일을 채워가는 흐름. 행정실(DB⑭)처럼
// 전체 이력을 검색할 수 있어야 하고, 오늘의 일정에는 마감일 기준으로 노출된다.

export type MaterialTask = {
  id: string;
  title: string;
  requesterName: string;
  ownerName: string;
  content: string;
  progress: number;
  status: string;
  dueDate: string | null;
  fileLocation: string | null;
  files: { name: string; url: string }[];
};

function toMaterialTask(p: any, staffMap: Map<string, string>): MaterialTask {
  const requesterId = getRelationIds(p, "요청자")[0];
  const ownerId = getRelationIds(p, "담당자")[0];
  return {
    id: p.id,
    title: getTitle(p, "제목"),
    requesterName: requesterId ? staffMap.get(requesterId) ?? "-" : "-",
    ownerName: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
    content: getRichText(p, "작업내용"),
    progress: getNumber(p, "작업률") ?? 0,
    status: getSelect(p, "상태") ?? "요청됨",
    dueDate: getDate(p, "마감일"),
    fileLocation: getUrl(p, "파일저장위치"),
    files: getFiles(p, "원본파일"),
  };
}

// original_files(jsonb) 항목 → 실제로 열람 가능한 {name,url}로 바꾼다.
// source:"supabase"면 private bucket이라 매번 새 서명 URL을 발급해야
// 하고(저장해둔 URL이 없음 — 애초에 만료되는 값이라 안 만든다), 그 외
// (source:"notion" 또는 옛 마이그레이션 데이터로 source 자체가 없는 legacy
// 레코드)는 Notion mirror가 채워준 url을 그대로 쓴다 — 이 값은
// migrate_notion_to_supabase.mjs의 files() 추출기가 Notion "file_upload"
// 타입 파일의 url을 못 읽는 기존 한계 때문에 비어있을 수 있다(추측 아님,
// 코드로 확인: files()는 type이 'file'인 것만 file.url을 읽고 그 외엔
// external.url을 본다 — 'file_upload' 타입은 둘 다 아니라 빈 문자열이
// 된다). Supabase Storage로 전환되면 이 한계는 자연히 없어진다.
async function mapPgMaterialFiles(originalFiles: unknown): Promise<{ name: string; url: string }[]> {
  if (!Array.isArray(originalFiles)) return [];
  const out: { name: string; url: string }[] = [];
  for (const f of originalFiles) {
    if (!f || typeof f !== "object") continue;
    const name = (f as any).name ?? "파일";
    if ((f as any).source === "supabase" && typeof (f as any).path === "string") {
      const url = await createSignedMaterialFileUrl((f as any).path);
      if (url) out.push({ name, url });
      continue;
    }
    if (typeof (f as any).url === "string" && (f as any).url) {
      out.push({ name, url: (f as any).url });
    }
  }
  return out;
}

type PgMaterialRow = {
  id: string;
  notion_id: string | null;
  title: string | null;
  requester_notion_ids: string[];
  owner_notion_ids: string[];
  content: string | null;
  progress: number | null;
  status: string | null;
  due_date: string | null;
  file_location: string | null;
  original_files: unknown;
  source_payload: any;
};

async function mapPgMaterialTask(r: PgMaterialRow, staffMap: Map<string, string>): Promise<MaterialTask> {
  const requesterId = r.requester_notion_ids?.[0];
  const ownerId = r.owner_notion_ids?.[0];
  return {
    id: (r.notion_id as string | null) ?? r.id,
    title: r.title ?? "",
    requesterName: requesterId ? staffMap.get(requesterId) ?? "-" : "-",
    ownerName: ownerId ? staffMap.get(ownerId) ?? "-" : "-",
    content: r.content ?? "",
    progress: r.progress ?? 0,
    status: r.status ?? "요청됨",
    dueDate: r.due_date ?? null,
    fileLocation: r.file_location ?? null,
    files: await mapPgMaterialFiles(r.original_files),
  };
}

// 전체보기(행정실과 동일한 RecentListCard 재사용)용 — 마감일이 가까운 순.
export async function listMaterialTasks(): Promise<MaterialTask[]> {
  if (getDbProvider() === "postgres") {
    const [rows, staffMap] = await Promise.all([pgQueryRaw("MATERIAL", "select=*"), pgStaffNameMap()]);
    const tasks = await Promise.all(rows.filter(pgNotArchived).map((r) => mapPgMaterialTask(r as unknown as PgMaterialRow, staffMap)));
    return tasks.sort((a, b) => (a.dueDate ?? "9999-99-99").localeCompare(b.dueDate ?? "9999-99-99"));
  }
  const [results, staffMap] = await Promise.all([
    queryAllPages({ data_source_id: DB.MATERIAL }),
    staffNameMap(),
  ]);
  return results
    .map((p: any) => toMaterialTask(p, staffMap))
    .sort((a, b) => (a.dueDate ?? "9999-99-99").localeCompare(b.dueDate ?? "9999-99-99"));
}

// 오늘의 일정 섹션용 — 마감일이 정확히 그 날짜인 항목만.
export async function getMaterialTasksForDate(date: string): Promise<MaterialTask[]> {
  if (getDbProvider() === "postgres") {
    const [rows, staffMap] = await Promise.all([pgQueryRaw("MATERIAL", `due_date=eq.${date}`), pgStaffNameMap()]);
    return Promise.all(rows.filter(pgNotArchived).map((r) => mapPgMaterialTask(r as unknown as PgMaterialRow, staffMap)));
  }
  const [results, staffMap] = await Promise.all([
    queryAllPages({
      data_source_id: DB.MATERIAL,
      filter: { property: "마감일", date: { equals: date } },
    }),
    staffNameMap(),
  ]);
  return results.map((p: any) => toMaterialTask(p, staffMap));
}

// 교사가 작업요청 — 담당자는 비워둔 채 등록 가능(나중에 배정).
export async function createMaterialTask(input: {
  title: string;
  requesterName?: string;
  ownerName?: string;
  content: string;
  dueDate: string;
  fileLocation?: string;
  fileUploadId?: string;
  fileName?: string;
}) {
  const [requesterId, ownerId] = await Promise.all([
    input.requesterName ? findStaffIdByName(input.requesterName) : null,
    input.ownerName ? findStaffIdByName(input.ownerName) : null,
  ]);

  if (getDbProvider() === "postgres") {
    const originalFiles = input.fileUploadId ? [buildMaterialFileEntry(input.fileUploadId, input.fileName ?? "원본파일")] : [];
    const [requesterPgId, ownerPgId] = await Promise.all([
      requesterId ? pgResolveRelationId("STAFF", requesterId) : Promise.resolve(null),
      ownerId ? pgResolveRelationId("STAFF", ownerId) : Promise.resolve(null),
    ]);
    const row = await pgInsertRow("MATERIAL", {
      title: input.title,
      requester_id: requesterPgId,
      requester_notion_ids: requesterId ? [requesterId] : [],
      owner_id: ownerPgId,
      owner_notion_ids: ownerId ? [ownerId] : [],
      content: input.content,
      progress: 0,
      status: "요청됨",
      due_date: input.dueDate,
      file_location: input.fileLocation ?? null,
      original_files: originalFiles,
    });
    fireAndForget("notion:createMaterialTask", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.MATERIAL } as any,
        properties: {
          제목: { title: [{ text: { content: input.title } }] },
          ...(requesterId ? { 요청자: { relation: [{ id: requesterId }] } } : {}),
          ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
          작업내용: { rich_text: [{ text: { content: input.content } }] },
          작업률: { number: 0 },
          상태: { select: { name: "요청됨" } },
          마감일: { date: { start: input.dueDate } },
          ...(input.fileLocation ? { 파일저장위치: { url: input.fileLocation } } : {}),
          // Supabase Storage 업로드는 Notion에 미러할 방법이 없다(원본
          // 바이트가 Notion에 없음) — notion-storage 업로드일 때만 원본파일
          // relation도 같이 보낸다.
          ...(input.fileUploadId && originalFiles[0]?.source === "notion"
            ? { 원본파일: { files: [{ type: "file_upload", file_upload: { id: input.fileUploadId }, name: input.fileName } as any] } }
            : {}),
        } as any,
      });
      await pgSetNotionId("MATERIAL", row.id, page.id);
    });
    return;
  }

  const created = await notion.pages.create({
    parent: { data_source_id: DB.MATERIAL } as any,
    properties: {
      제목: { title: [{ text: { content: input.title } }] },
      ...(requesterId ? { 요청자: { relation: [{ id: requesterId }] } } : {}),
      ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
      작업내용: { rich_text: [{ text: { content: input.content } }] },
      작업률: { number: 0 },
      상태: { select: { name: "요청됨" } },
      마감일: { date: { start: input.dueDate } },
      ...(input.fileLocation ? { 파일저장위치: { url: input.fileLocation } } : {}),
      ...(input.fileUploadId
        ? { 원본파일: { files: [{ type: "file_upload", file_upload: { id: input.fileUploadId }, name: input.fileName } as any] } }
        : {}),
    } as any,
  });
  await dualWriteEntity("MATERIAL", created);
}

export async function updateMaterialTask(
  id: string,
  input: {
    ownerName?: string;
    progress?: number;
    status?: string;
    fileLocation?: string;
    content?: string;
    dueDate?: string;
  }
) {
  let ownerId: string | null | undefined;
  if (input.ownerName !== undefined) ownerId = input.ownerName ? await findStaffIdByName(input.ownerName) : null;

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (ownerId !== undefined) {
      patch.owner_notion_ids = ownerId ? [ownerId] : [];
      patch.owner_id = await pgResolveRelationId("STAFF", ownerId);
    }
    if (input.progress !== undefined) patch.progress = input.progress;
    if (input.status !== undefined) patch.status = input.status;
    if (input.fileLocation !== undefined) patch.file_location = input.fileLocation || null;
    if (input.content !== undefined) patch.content = input.content;
    if (input.dueDate) patch.due_date = input.dueDate;
    await pgPatchByNotionId("MATERIAL", id, patch);
    fireAndForget("notion:updateMaterialTask", () => {
      const properties: any = {};
      if (ownerId !== undefined) properties["담당자"] = { relation: ownerId ? [{ id: ownerId }] : [] };
      if (input.progress !== undefined) properties["작업률"] = { number: input.progress };
      if (input.status !== undefined) properties["상태"] = { select: { name: input.status } };
      if (input.fileLocation !== undefined) properties["파일저장위치"] = { url: input.fileLocation || null };
      if (input.content !== undefined) properties["작업내용"] = { rich_text: [{ text: { content: input.content } }] };
      if (input.dueDate) properties["마감일"] = { date: { start: input.dueDate } };
      return notion.pages.update({ page_id: id, properties });
    });
    return;
  }

  const properties: any = {};
  if (ownerId !== undefined) properties["담당자"] = { relation: ownerId ? [{ id: ownerId }] : [] };
  if (input.progress !== undefined) properties["작업률"] = { number: input.progress };
  if (input.status !== undefined) properties["상태"] = { select: { name: input.status } };
  if (input.fileLocation !== undefined) properties["파일저장위치"] = { url: input.fileLocation || null };
  if (input.content !== undefined) properties["작업내용"] = { rich_text: [{ text: { content: input.content } }] };
  if (input.dueDate) properties["마감일"] = { date: { start: input.dueDate } };
  const updated = await notion.pages.update({ page_id: id, properties });
  await dualWriteEntity("MATERIAL", updated);
}

// 원본파일 업로드 — 이 작업의 최신 원본으로 교체한다(누적 첨부는 지원하지
// 않음).
//
// staff.md PART 17: 원장 지시로 신규 업로드는 Supabase Storage(private
// bucket)로 옮긴다 — bucket이 실제로 production에 만들어지고
// ACADEMY_MATERIAL_STORAGE_PROVIDER=supabase가 켜지기 전까지는(getMaterialStorageProvider)
// 기존 Notion File Upload API 경로를 그대로 쓴다(운영 동작 무변경, 안전).
// 반환값 fileUploadId는 어느 쪽이든 호출부(createMaterialTask/uploadMaterialFile)가
// "이 업로드를 가리키는 불투명한 문자열"로만 다루면 되게 형태를 통일했다
// (Supabase면 storage 경로, Notion이면 file_upload id) — 클라이언트/API
// 라우트는 이 차이를 몰라도 된다.
export async function createFileUploadDraft(
  filename: string,
  contentType: string,
  data: Blob
): Promise<{ fileUploadId: string; filename: string }> {
  if (getMaterialStorageProvider() === "supabase") {
    const stored = await uploadMaterialFileToStorage(filename, contentType, data);
    return { fileUploadId: stored.path, filename };
  }
  const created = await notion.fileUploads.create({
    mode: "single_part",
    filename,
    content_type: contentType,
  });
  await notion.fileUploads.send({ file_upload_id: created.id, file: { filename, data } });
  return { fileUploadId: created.id, filename };
}

// material_tasks.original_files(jsonb)에 저장할 항목 하나를 만든다.
// source로 나중에(목록 조회 시) signed URL을 새로 발급할지(supabase),
// 저장된 값을 그대로 쓸지(notion, 최선 노력) 구분한다.
function buildMaterialFileEntry(fileUploadId: string, filename: string): Record<string, unknown> {
  if (getMaterialStorageProvider() === "supabase") {
    return { name: filename, path: fileUploadId, source: "supabase" };
  }
  return { name: filename, notionFileUploadId: fileUploadId, source: "notion" };
}

// 기존 작업의 원본파일을 새로 올린 것으로 교체한다.
export async function uploadMaterialFile(pageId: string, filename: string, contentType: string, data: Blob) {
  const { fileUploadId } = await createFileUploadDraft(filename, contentType, data);
  const entry = buildMaterialFileEntry(fileUploadId, filename);

  if (getDbProvider() === "postgres") {
    await pgPatchByNotionId("MATERIAL", pageId, { original_files: [entry] });
    // Supabase Storage로 올라간 바이트는 Notion에 미러할 방법이 없다(원본이
    // Notion에 없음) — notion-storage 업로드일 때만 Notion 원본파일
    // relation도 best-effort로 채운다.
    if (entry.source === "notion") {
      fireAndForget("notion:uploadMaterialFile", () =>
        notion.pages.update({
          page_id: pageId,
          properties: { 원본파일: { files: [{ type: "file_upload", file_upload: { id: fileUploadId }, name: filename } as any] } } as any,
        })
      );
    }
    return;
  }

  const updated = await notion.pages.update({
    page_id: pageId,
    properties: {
      원본파일: { files: [{ type: "file_upload", file_upload: { id: fileUploadId }, name: filename } as any] },
    } as any,
  });
  await dualWriteEntity("MATERIAL", updated);
}

// ---- 학생별 시험대비 (DB⑨) ----
// Lesson별 암기여부, 워크북/기출모의고사 체크리스트처럼 학생마다 구조가
// 가변적인 항목이 많아 Notion 속성을 30개 넘게 쪼개는 대신 "데이터" 필드
// 하나에 JSON으로 저장하고, 이 앱이 구조화된 폼으로 읽고 쓴다(lib/examPrep.ts
// 참고). 학생당 시험대비 시트는 하나만 유지 — 새 시험을 준비할 때는 시험명/
// 범위를 바꿔가며 같은 시트를 이어서 편집한다(진도/기출 DB③④처럼 날짜별
// 이력을 남기지 않음).

// 고등 데이터 구조를 "텍스트(교과서/부교재/모의고사/학교프린트)마다 워크북
// 9단계+단어암기를 각각 추적"하는 형태로 재설계하면서 예전에 저장된 시트
// (textbook/supplementary가 단일 문자열, mockExams/schoolPrints가 워크북과
// 무관한 평평한 목록)를 새 구조로 옮겨준다. 예전엔 이 세분화 자체가 없었으므로
// 완료 여부를 지어내지 않고 텍스트 이름/범위만 옮기고 9단계는 전부 미완료로
// 시작한다 — 그래서 마이그레이션 직후 진행률이 예전보다 낮게 보일 수 있는데,
// 이건 새로 생긴 더 세밀한 기준을 적용한 정직한 결과다.
// "18-40" 처럼 숫자범위/목록으로만 이루어진 문자열인지 — 옛날 모의고사
// 데이터의 detail이 이 모양이면(번호 여러 개를 통째로 한 항목에 뭉쳐놓은
// 것) 지금 방식(번호 하나=항목 하나, 회차명은 detail)으로 풀어써야
// "학교별 시험범위 입력"과 같은 모양이 되어 특이 케이스가 안 생긴다.
function isNumberRangeText(text: string): boolean {
  return /^\s*\d+\s*[-~]?\s*\d*(\s*,\s*\d+\s*[-~]?\s*\d*)*\s*$/.test(text) && /\d/.test(text);
}

function migrateHighData(rawHigh: any): HighData {
  if (rawHigh && Array.isArray(rawHigh.textSources)) {
    return { textSources: rawHigh.textSources as TextSource[], textAnalysisProgress: rawHigh.textAnalysisProgress ?? "" };
  }
  const sources: TextSource[] = [];
  if (rawHigh?.textbook) sources.push(newTextSource("교과서", rawHigh.textbook));
  if (rawHigh?.supplementary) sources.push(newTextSource("부교재", rawHigh.supplementary));
  for (const list of [rawHigh?.mockExams, rawHigh?.mockExams2]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item?.label) continue;
      const detail = item.detail ?? "";
      if (detail && isNumberRangeText(detail)) {
        // 예: label="2606 H2", detail="18-40" → "18번"~"40번" 각각을
        // 회차명 "2606 H2"를 공유하는 독립 항목으로 펼친다(지금 화면의
        // "번호 범위로 추가"가 만드는 모양과 동일해서 그룹 접기도 그대로 먹힘).
        for (const label of parseNumberRange(detail)) {
          sources.push({ ...newTextSource("모의고사", label), detail: item.label });
        }
      } else {
        sources.push({ ...newTextSource("모의고사", item.label), detail });
      }
    }
  }
  for (const item of Array.isArray(rawHigh?.schoolPrints) ? rawHigh.schoolPrints : []) {
    if (!item?.label) continue;
    sources.push({ ...newTextSource("학교프린트", item.label), detail: item.detail ?? "" });
  }
  return { textSources: sources, textAnalysisProgress: rawHigh?.textAnalysisProgress ?? "" };
}

// 중등도 고등과 같은 이유로 재설계: 교과서/부교재를 단일 문자열이 아니라
// 과(Lesson)마다 워크북 9단계+단어암기를 추적하는 TextSource 배열로,
// 연습문제 5종(자주틀리는문제/기출문제/추가문제/백발백중/적중백)은
// 카테고리별 체크리스트(Record)로 바꾼다. 예전 lessons의 본문암기/
// 대화문암기/성취도/진도메모는 각 과 TextSource로, practiceItems(단일
// NamedItem 5개)는 매칭되는 카테고리의 첫 항목으로 그대로 옮긴다 —
// 워크북 9단계는 예전에 없던 기준이라 고등과 동일하게 미체크로 시작한다.
function migrateMiddleData(rawMiddle: any): MiddleData {
  if (rawMiddle && Array.isArray(rawMiddle.textSources) && rawMiddle.practiceItems && !Array.isArray(rawMiddle.practiceItems)) {
    return {
      textSources: rawMiddle.textSources as TextSource[],
      schoolPrint: rawMiddle.schoolPrint ?? "",
      practiceItems: { ...emptyPracticeItems(), ...rawMiddle.practiceItems },
    };
  }

  const textSources: TextSource[] = [];
  for (const lesson of Array.isArray(rawMiddle?.lessons) ? rawMiddle.lessons : []) {
    textSources.push({
      ...newMiddleTextSource("교과서", lesson?.name ?? ""),
      detail: rawMiddle?.textbook ?? "",
      memo: lesson?.progress ?? "",
      bodyMemorized: !!lesson?.bodyMemorized,
      dialogueMemorized: !!lesson?.dialogueMemorized,
      achievement: lesson?.achievement ?? "",
    });
  }

  const practiceItems = emptyPracticeItems();
  for (const item of Array.isArray(rawMiddle?.practiceItems) ? rawMiddle.practiceItems : []) {
    const cat = (MIDDLE_PRACTICE_CATEGORIES as readonly string[]).includes(item?.label) ? (item.label as PracticeCategory) : null;
    if (cat) practiceItems[cat].push({ ...item, label: "" });
  }

  return { textSources, schoolPrint: rawMiddle?.schoolPrint ?? "", practiceItems };
}

function parseExamPrepData(raw: string, level: SchoolLevel): ExamPrepData {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.level === "중등") return { level: "중등", middle: migrateMiddleData(parsed.middle) };
      if (parsed?.level === "고등") return { level: "고등", high: migrateHighData(parsed.high) };
    } catch {
      // 손상된 JSON이면 빈 시트로 대체
    }
  }
  return defaultDataFor(level);
}

export async function getExamPrepSheet(studentId: string): Promise<ExamPrepSheet> {
  const isPostgres = getDbProvider() === "postgres";
  const [student, res] = await Promise.all([
    getStudent(studentId),
    isPostgres
      ? pgQueryRaw("EXAM_PREP", `student_notion_ids=cs.{${encodeURIComponent(studentId)}}`).then((rows) => ({
          results: rows
            .filter(pgNotArchived)
            .sort((a, b) => ((b.updated_on as string) ?? "").localeCompare((a.updated_on as string) ?? ""))
            .slice(0, 1),
        }))
      : notion.dataSources.query({
          data_source_id: DB.EXAM_PREP,
          filter: { property: "학생", relation: { contains: studentId } },
          sorts: [{ property: "갱신일", direction: "descending" }],
          page_size: 1,
        }),
  ]);

  // 시험범위·시험일은 더 이상 학생별로 따로 관리하지 않는다 — 같은
  // 학교+학년이면 항상 같은 값이라, DB⑩학교별시험범위에서 최신 값을 읽어와
  // 그대로 보여준다(편집은 그 테이블에서만; 개별 학생 시트에서는 읽기 전용).
  const schoolExamRange = await getSchoolExamRange(student.school, student.grade ?? "");
  const examDDay = schoolExamRange?.examStartDate ? daysUntilKST(schoolExamRange.examStartDate) : null;

  const fallbackLevel = levelFromGrade(student.grade) ?? "중등";
  const page = (res.results[0] as any) ?? null;
  if (!page) {
    return {
      id: null,
      studentId,
      studentName: student.name,
      school: student.school,
      grade: student.grade,
      level: fallbackLevel,
      examTitle: "",
      examRange: schoolExamRange?.examRange ?? "",
      examDate: schoolExamRange?.examStartDate ?? null,
      examEndDate: schoolExamRange?.examEndDate ?? null,
      examDDay,
      teachers: [],
      progress: 0,
      weakPoints: "",
      updatedAt: null,
      data: mergeSchoolUnits(defaultDataFor(fallbackLevel), schoolExamRange),
    };
  }

  const level = isPostgres
    ? ((page.school_level as SchoolLevel | null) ?? fallbackLevel)
    : ((getSelect(page, "학교급") as SchoolLevel | null) ?? fallbackLevel);
  return {
    id: isPostgres ? ((page.notion_id as string | null) ?? (page.id as string)) : page.id,
    studentId,
    studentName: student.name,
    school: student.school,
    grade: student.grade,
    level,
    examTitle: isPostgres ? ((page.exam_title as string) ?? "") : getRichText(page, "시험명"),
    examRange: schoolExamRange?.examRange ?? "",
    examDate: schoolExamRange?.examStartDate ?? null,
    examEndDate: schoolExamRange?.examEndDate ?? null,
    examDDay,
    teachers: isPostgres ? splitTeachers((page.teachers as string) ?? "") : splitTeachers(getRichText(page, "담당교사")),
    progress: isPostgres ? ((page.progress as number | null) ?? 0) : (getNumber(page, "진행률") ?? 0),
    weakPoints: isPostgres ? ((page.weak_points as string) ?? "") : getRichText(page, "취약부분"),
    updatedAt: isPostgres ? ((page.updated_on as string | null) ?? null) : getDate(page, "갱신일"),
    // 이미 저장된 시트가 있는 학생은 여기서 더 이상 학교 단원을 재병합하지
    // 않는다 — 매번 읽을 때마다 병합하면, 학생이 명시적으로 지운 단원이
    // DB⑩에 그대로 남아있는 한 열 때마다 계속 되살아나는 문제가 있었다
    // (2026-08-17 임채민 사례로 발견). 이제 병합은 upsertSchoolExamRange가
    // 저장되는 시점에 pushSchoolUnitsToStudents가 1회만 밀어넣고, 그 뒤로는
    // 학생이 지우면 지운 채로 유지된다.
    data: isPostgres ? parseExamPrepData(JSON.stringify(page.exam_data ?? null), level) : parseExamPrepData(getRichText(page, "데이터"), level),
  };
}

// DB⑩(학교별 시험범위)이 저장되는 시점에, 같은 학교+학년의 이미 저장된
// 시험대비 시트들에 "지금 없는 단원만" 즉시 채워 넣는다 — getExamPrepSheet는
// 더 이상 읽을 때마다 재병합하지 않으므로, 새 단원이 학생 시트에 반영되는
// 유일한 통로가 이 함수다. 아직 시트 자체가 없는 학생(페이지 미생성)은
// 건드리지 않는다 — 그 학생은 처음 시트를 열 때 getExamPrepSheet의 "no page"
// 분기가 알아서 최신 DB⑩ 값으로 채워준다.
export async function pushSchoolUnitsToStudents(entry: SchoolExamRangeEntry): Promise<number> {
  const entries = await getAllExamPrepEntries();
  const targets = entries.filter((e) => e.student.school === entry.school && e.student.grade === entry.grade);
  const isPostgres = getDbProvider() === "postgres";
  let updated = 0;
  await Promise.all(
    targets.map(async (e) => {
      const merged = mergeSchoolUnits(e.data, entry);
      if (merged === e.data) return;
      if (isPostgres) {
        await pgPatchByNotionId("EXAM_PREP", e.id, { exam_data: merged, progress: computeProgress(merged) });
        fireAndForget("notion:pushSchoolUnitsToStudents", () =>
          notion.pages.update({
            page_id: e.id,
            properties: { 데이터: { rich_text: chunkRichText(JSON.stringify(merged)) }, 진행률: { number: computeProgress(merged) } },
          })
        );
      } else {
        const updatedPage = await notion.pages.update({
          page_id: e.id,
          properties: {
            데이터: { rich_text: chunkRichText(JSON.stringify(merged)) },
            진행률: { number: computeProgress(merged) },
          },
        });
        await dualWriteEntity("EXAM_PREP", updatedPage);
      }
      updated++;
    })
  );
  return updated;
}

export async function saveExamPrepSheet(input: {
  id: string | null;
  studentId: string;
  level: SchoolLevel;
  examTitle: string;
  examRange: string;
  examDate: string | null;
  teachers: string[];
  weakPoints: string;
  data: ExamPrepData;
}): Promise<{ id: string; progress: number }> {
  const progress = computeProgress(input.data);

  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {
      school_level: input.level,
      exam_title: input.examTitle,
      teachers: joinTeachers(input.teachers),
      progress,
      weak_points: input.weakPoints,
      exam_data: input.data,
      updated_on: todayKST(),
    };
    const buildNotionProps = () => ({
      학교급: { select: { name: input.level } },
      시험명: { rich_text: [{ text: { content: input.examTitle } }] },
      시험범위: { rich_text: [{ text: { content: input.examRange } }] },
      담당교사: { rich_text: [{ text: { content: joinTeachers(input.teachers) } }] },
      진행률: { number: progress },
      취약부분: { rich_text: [{ text: { content: input.weakPoints } }] },
      데이터: { rich_text: chunkRichText(JSON.stringify(input.data)) },
      갱신일: { date: { start: todayKST() } },
      시험일: input.examDate ? { date: { start: input.examDate } } : { date: null },
    });

    if (input.id) {
      await pgPatchByNotionId("EXAM_PREP", input.id, patch);
      fireAndForget("notion:saveExamPrepSheet", async () => {
        const row = await pgGetByNotionId("EXAM_PREP", input.id!);
        const notionId = row?.notion_id as string | undefined;
        if (!notionId) return; // 아직 미러 전인 postgres-only 행 — best-effort
        const updated = await notion.pages.update({ page_id: notionId, properties: buildNotionProps() });
        await dualWriteEntity("EXAM_PREP", updated);
      });
      return { id: input.id, progress };
    }

    const [studentRow, studentPgId] = await Promise.all([
      pgGetByNotionId("STUDENT", input.studentId),
      pgResolveRelationId("STUDENT", input.studentId),
    ]);
    const studentName = (studentRow?.name as string | undefined) ?? "-";
    const row = await pgInsertRow("EXAM_PREP", {
      title: `${studentName} ${input.examTitle || "시험대비"}`,
      student_id: studentPgId,
      student_notion_ids: [input.studentId],
      ...patch,
    });
    fireAndForget("notion:saveExamPrepSheet", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.EXAM_PREP } as any,
        properties: {
          제목: { title: [{ text: { content: `${studentName} ${input.examTitle || "시험대비"}` } }] },
          학생: { relation: [{ id: input.studentId }] },
          ...buildNotionProps(),
        } as any,
      });
      await pgSetNotionId("EXAM_PREP", row.id, page.id);
    });
    return { id: row.id, progress };
  }

  const properties: any = {
    학교급: { select: { name: input.level } },
    시험명: { rich_text: [{ text: { content: input.examTitle } }] },
    시험범위: { rich_text: [{ text: { content: input.examRange } }] },
    담당교사: { rich_text: [{ text: { content: joinTeachers(input.teachers) } }] },
    진행률: { number: progress },
    취약부분: { rich_text: [{ text: { content: input.weakPoints } }] },
    // 텍스트별 워크북 9단계 체크리스트를 전부 담다 보니 Notion의 rich_text
    // 블록당 2000자 제한을 쉽게 넘어 저장이 실패했다 — 2000자씩 여러 블록으로
    // 나눠 담는다(getRichText가 읽을 때 이미 여러 블록을 이어붙이도록 돼 있음).
    데이터: { rich_text: chunkRichText(JSON.stringify(input.data)) },
    갱신일: { date: { start: todayKST() } },
    시험일: input.examDate ? { date: { start: input.examDate } } : { date: null },
  };

  if (input.id) {
    const updated = await notion.pages.update({ page_id: input.id, properties });
    await dualWriteEntity("EXAM_PREP", updated);
    return { id: input.id, progress };
  }

  const studentPage: any = await notion.pages.retrieve({ page_id: input.studentId });
  const studentName = getTitle(studentPage, "이름");
  const page = await notion.pages.create({
    parent: { data_source_id: DB.EXAM_PREP } as any,
    properties: {
      제목: { title: [{ text: { content: `${studentName} ${input.examTitle || "시험대비"}` } }] },
      학생: { relation: [{ id: input.studentId }] },
      ...properties,
    } as any,
  });
  await dualWriteEntity("EXAM_PREP", page);
  return { id: page.id, progress };
}

// 학생별 최신 시험대비 시트 하나씩 — 현황판/getExamPrepTemplate(동일
// 학교/학년 자동입력)/pushSchoolUnitsToStudents/broadcastTextSourceSteps가
// 공통으로 쓴다. Notion page/Postgres row 차이를 여기서 한 번만 흡수해
// provider-무관 shape으로 돌려준다 — 호출부 4곳이 각자 getSelect/getRichText를
// 반복하지 않아도 된다(staff.md PART 15).
type ExamPrepEntry = {
  // dual-id(notion_id 있으면 그것, 없으면 postgres 고유 id) — 쓰기 쪽에서
  // pgPatchByNotionId/notion.pages.update 양쪽에 그대로 넘길 수 있다.
  id: string;
  studentId: string;
  student: Awaited<ReturnType<typeof getStudent>>;
  level: SchoolLevel;
  data: ExamPrepData;
  examTitle: string;
  teachers: string[];
  progress: number;
  weakPoints: string;
  updatedAt: string | null;
};

async function getAllExamPrepEntries(): Promise<ExamPrepEntry[]> {
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("EXAM_PREP", "select=*");
    const sorted = rows
      .filter(pgNotArchived)
      .sort((a, b) => ((b.updated_on as string) ?? "").localeCompare((a.updated_on as string) ?? ""));
    const byStudent = new Map<string, Record<string, unknown>>();
    for (const r of sorted) {
      const sid = (r.student_notion_ids as string[] | undefined)?.[0];
      if (!sid || byStudent.has(sid)) continue;
      byStudent.set(sid, r);
    }
    const studentIds = Array.from(byStudent.keys());
    const students = await Promise.all(studentIds.map((id) => getStudent(id)));
    return studentIds.map((id, i) => {
      const r = byStudent.get(id)!;
      const level = (r.school_level as SchoolLevel | null) ?? "중등";
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        studentId: id,
        student: students[i],
        level,
        data: parseExamPrepData(JSON.stringify(r.exam_data ?? null), level),
        examTitle: (r.exam_title as string) ?? "",
        teachers: splitTeachers((r.teachers as string) ?? ""),
        progress: (r.progress as number | null) ?? 0,
        weakPoints: (r.weak_points as string) ?? "",
        updatedAt: (r.updated_on as string | null) ?? null,
      };
    });
  }

  const results = await queryAllPages({
    data_source_id: DB.EXAM_PREP,
    sorts: [{ property: "갱신일", direction: "descending" }],
  });

  // 갱신일 내림차순이라 학생별로 먼저 만난 것이 최신 시트.
  const byStudent = new Map<string, any>();
  for (const p of results as any[]) {
    const studentId = getRelationIds(p, "학생")[0];
    if (!studentId || byStudent.has(studentId)) continue;
    byStudent.set(studentId, p);
  }

  const studentIds = Array.from(byStudent.keys());
  const students = await Promise.all(studentIds.map((id) => getStudent(id)));
  return studentIds.map((id, i) => {
    const p = byStudent.get(id);
    const level = (getSelect(p, "학교급") as SchoolLevel | null) ?? "중등";
    return {
      id: p.id,
      studentId: id,
      student: students[i],
      level,
      data: parseExamPrepData(getRichText(p, "데이터"), level),
      examTitle: getRichText(p, "시험명"),
      teachers: splitTeachers(getRichText(p, "담당교사")),
      progress: getNumber(p, "진행률") ?? 0,
      weakPoints: getRichText(p, "취약부분"),
      updatedAt: getDate(p, "갱신일"),
    };
  });
}

// 현황판/진도표 — 시험대비 시트가 있는 모든 학생을 한 번에 모아온다.
export async function listExamPrepOverview() {
  const [entries, examMap, schoolRangeMap] = await Promise.all([
    getAllExamPrepEntries(),
    latestExamScoreMap(),
    getSchoolExamRangeLatestMap(),
  ]);

  return entries.map((e) => {
    const s = e.student;
    return {
      studentId: s.id,
      studentName: s.name,
      school: s.school,
      grade: s.grade,
      level: e.level,
      examTitle: e.examTitle,
      examRange: schoolRangeMap.get(`${s.school}|${s.grade ?? ""}`)?.examRange ?? "",
      examDate: schoolRangeMap.get(`${s.school}|${s.grade ?? ""}`)?.examStartDate ?? null,
      examDDay: (() => {
        const start = schoolRangeMap.get(`${s.school}|${s.grade ?? ""}`)?.examStartDate;
        return start ? daysUntilKST(start) : null;
      })(),
      teachers: e.teachers,
      progress: e.progress,
      weakPoints: e.weakPoints,
      updatedAt: e.updatedAt,
      latestExam: examMap.get(s.id) ?? null,
      categories: computeCategoryBreakdown(e.data),
    };
  });
}

// 같은 학교+학년 학생들의 시험대비 시트를 모아 시험대비명/교과서/부교재/
// 학교프린트/담당교사 표기를 통일할 수 있도록 자동입력 값과 자동완성 후보를
// 만든다. 시험범위는 DB⑩학교별시험범위(getSchoolExamRange)가 담당하므로
// 여기서는 다루지 않는다. 대상이 하나도 없으면 null.
export async function getExamPrepTemplate(input: {
  school: string;
  grade: string;
  excludeStudentId: string;
}): Promise<ExamPrepTemplate> {
  const entries = await getAllExamPrepEntries();
  const matches = entries.filter(
    (e) => e.student.id !== input.excludeStudentId && e.student.school === input.school && e.student.grade === input.grade
  );
  if (matches.length === 0) return null;

  const uniq = (vals: (string | null | undefined)[]) =>
    Array.from(new Set(vals.filter((v): v is string => !!v && v.trim() !== "")));

  // 중등(과 단위)/고등(교재 단위) 둘 다 이제 교과서/부교재는 textSources
  // 배열이라, 카테고리별 텍스트 이름만 뽑아 자동입력/자동완성 후보로 쓴다.
  // 학교프린트는 중등은 아직 단일 문자열 필드라 별도로 처리한다.
  const textSourcesOf = (data: ExamPrepData): TextSource[] => (data.level === "중등" ? data.middle.textSources : data.high.textSources);
  const labelsOf = (data: ExamPrepData, category: TextCategory): string[] =>
    textSourcesOf(data)
      .filter((t) => t.category === category)
      .map((t) => t.label);
  const schoolPrintOf = (data: ExamPrepData): string =>
    data.level === "중등" ? data.middle.schoolPrint : labelsOf(data, "학교프린트").join(", ");

  // getAllExamPrepEntries()는 갱신일 내림차순이므로 matches[0]가 최신.
  const latest = matches[0];
  return {
    level: latest.level,
    latest: {
      examTitle: latest.examTitle,
      teachers: latest.teachers,
      textbook: labelsOf(latest.data, "교과서").join(", "),
      supplementary: labelsOf(latest.data, "부교재").join(", "),
      schoolPrint: schoolPrintOf(latest.data),
    },
    examTitleOptions: uniq(matches.map((m) => m.examTitle)),
    textbookOptions: uniq(matches.flatMap((m) => labelsOf(m.data, "교과서"))),
    supplementaryOptions: uniq(matches.flatMap((m) => labelsOf(m.data, "부교재"))),
    schoolPrintOptions: uniq(matches.map((m) => schoolPrintOf(m.data))),
    schoolPrintItemLabels: uniq(matches.flatMap((m) => labelsOf(m.data, "학교프린트"))),
  };
}

// ---- DB⑩학교별시험범위 — 학교+학년 단위로 관리하는 시험범위 ----
// 학교 하나가 학기마다 시험(중간/기말 등)을 여러 번 치르므로 항목이 계속
// 쌓인다. "현재" 값은 갱신일이 가장 최근인 항목으로 가린다. 학생 시트는
// 이 값을 읽기 전용으로만 보여주고(개별 진도·교과서 등 다른 필드는 절대
// 건드리지 않음), 실제 수정은 "학교 찾기" 화면에서 이 테이블에만 한다.
export type CategoryUnits = { name: string; units: string[] };

// 카테고리(교과서/부교재/모의고사/학교프린트)별로 노션 속성 이름이 다르다 —
// "OO명"(공통 교재명/시리즈명, 모의고사·학교프린트는 보통 비워둠)과
// "OO단원"(쉼표로 구분된 단원/회차/항목 목록).
const CATEGORY_PROPS: Record<TextCategory, { name: string; units: string }> = {
  교과서: { name: "교과서명", units: "교과서단원" },
  부교재: { name: "부교재명", units: "부교재단원" },
  모의고사: { name: "모의고사명", units: "모의고사단원" },
  학교프린트: { name: "학교프린트명", units: "학교프린트단원" },
};

export type SchoolExamRangeEntry = {
  id: string;
  school: string;
  grade: string;
  examTitle: string;
  examRange: string;
  examStartDate: string | null;
  examEndDate: string | null;
  // 카테고리별 "단원 틀"만 학교+학년 단위로 동기화한다 — 어떤 단원이
  // 있는지만 맞추고, 단원별 워크북 진도·단어암기는 절대 건드리지 않는다.
  units: Record<TextCategory, CategoryUnits>;
  updatedAt: string | null;
};

function parseSchoolExamRangeEntry(page: any): SchoolExamRangeEntry {
  const units = {} as Record<TextCategory, CategoryUnits>;
  for (const cat of TEXT_CATEGORIES) {
    const props = CATEGORY_PROPS[cat];
    units[cat] = {
      name: getRichText(page, props.name),
      units: getRichText(page, props.units)
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean),
    };
  }
  return {
    id: page.id,
    school: getRichText(page, "학교"),
    grade: getSelect(page, "학년") ?? "",
    examTitle: getRichText(page, "시험명"),
    examRange: getRichText(page, "시험범위"),
    examStartDate: getDate(page, "시험시작일"),
    examEndDate: getDate(page, "시험종료일"),
    units,
    updatedAt: getDate(page, "갱신일"),
  };
}

// Notion 속성 이름(교과서명/교과서단원 등)과 1:1로 이미 설계된 기존
// school_exam_ranges 컬럼(textbook_name/textbook_units 등) — 새 컬럼 없이
// 카테고리 한글 라벨만 컬럼 접두사로 매핑하면 된다(staff.md PART 15).
const CATEGORY_COLUMN_PREFIX: Record<TextCategory, string> = {
  교과서: "textbook",
  부교재: "supplementary",
  모의고사: "mock",
  학교프린트: "print",
};

function mapPgSchoolExamRangeRow(row: Record<string, unknown>): SchoolExamRangeEntry {
  const units = {} as Record<TextCategory, CategoryUnits>;
  for (const cat of TEXT_CATEGORIES) {
    const prefix = CATEGORY_COLUMN_PREFIX[cat];
    const name = (row[`${prefix}_name`] as string | null) ?? "";
    const unitsRaw = (row[`${prefix}_units`] as string | null) ?? "";
    units[cat] = { name, units: unitsRaw.split(",").map((u) => u.trim()).filter(Boolean) };
  }
  return {
    id: (row.notion_id as string | null) ?? (row.id as string),
    school: (row.school as string) ?? "",
    grade: (row.grade as string) ?? "",
    examTitle: (row.exam_title as string) ?? "",
    examRange: (row.exam_range as string) ?? "",
    examStartDate: (row.exam_start as string | null) ?? null,
    examEndDate: (row.exam_end as string | null) ?? null,
    units,
    updatedAt: (row.updated_on as string | null) ?? null,
  };
}

async function getSchoolExamRangeEntriesFor(school: string, grade?: string): Promise<SchoolExamRangeEntry[]> {
  if (getDbProvider() === "postgres") {
    const filters = [`school=eq.${encodeURIComponent(school)}`];
    if (grade) filters.push(`grade=eq.${encodeURIComponent(grade)}`);
    const rows = await pgQueryRaw("SCHOOL_EXAM_RANGE", filters.join("&"));
    return rows
      .filter(pgNotArchived)
      .map(mapPgSchoolExamRangeRow)
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }
  const filters: any[] = [{ property: "학교", rich_text: { equals: school } }];
  if (grade) filters.push({ property: "학년", select: { equals: grade } });
  const results = await queryAllPages({
    data_source_id: DB.SCHOOL_EXAM_RANGE,
    filter: filters.length > 1 ? { and: filters } : filters[0],
    sorts: [{ property: "갱신일", direction: "descending" }],
  });
  return (results as any[]).map(parseSchoolExamRangeEntry);
}

// 학생 시트/현황판이 읽기 전용으로 표시할 "현재" 시험범위.
export async function getSchoolExamRange(school: string, grade: string): Promise<SchoolExamRangeEntry | null> {
  if (!school || !grade) return null;
  const entries = await getSchoolExamRangeEntriesFor(school, grade);
  return entries[0] ?? null;
}

// "학교 찾기" 관리 화면 — 학교+학년 하나의 현재값+과거 이력을 모두 보여준다.
export async function getSchoolExamRangeHistory(school: string, grade: string): Promise<SchoolExamRangeEntry[]> {
  return getSchoolExamRangeEntriesFor(school, grade);
}

// 현황판/진도표가 학생마다 따로 조회하지 않도록, 학교+학년별 "현재" 값을
// 한 번에 맵으로 만들어준다.
export async function getSchoolExamRangeLatestMap(): Promise<Map<string, SchoolExamRangeEntry>> {
  const map = new Map<string, SchoolExamRangeEntry>();
  if (getDbProvider() === "postgres") {
    const rows = await pgQueryRaw("SCHOOL_EXAM_RANGE", "select=*");
    const entries = rows
      .filter(pgNotArchived)
      .map(mapPgSchoolExamRangeRow)
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    for (const entry of entries) {
      const key = `${entry.school}|${entry.grade}`;
      if (!map.has(key)) map.set(key, entry);
    }
    return map;
  }
  const results = await queryAllPages({
    data_source_id: DB.SCHOOL_EXAM_RANGE,
    sorts: [{ property: "갱신일", direction: "descending" }],
  });
  for (const page of results as any[]) {
    const entry = parseSchoolExamRangeEntry(page);
    const key = `${entry.school}|${entry.grade}`;
    if (!map.has(key)) map.set(key, entry); // 갱신일 내림차순이라 먼저 만난 게 최신
  }
  return map;
}

// 학교+학년+시험명이 같은 항목이 이미 있으면 갱신하고, 없으면 새 항목(=새
// 시험 회차)을 만든다 — 과거 시험범위는 이력으로 남는다. 카테고리별 명칭/
// 단원은 "학교별 시험범위 입력" 화면이 매번 최신값으로 채운 채로 보내주므로
// 그대로 저장하면 시험 회차가 바뀌어도 자연히 이어진다.
export async function upsertSchoolExamRange(input: {
  school: string;
  grade: string;
  examTitle: string;
  examRange: string;
  examStartDate: string | null;
  examEndDate: string | null;
  units: Record<TextCategory, CategoryUnits>;
}): Promise<SchoolExamRangeEntry> {
  const existing = (await getSchoolExamRangeEntriesFor(input.school, input.grade)).find(
    (e) => e.examTitle === input.examTitle
  );
  const updatedAt = todayKST();

  if (getDbProvider() === "postgres") {
    const cleanUnits = {} as Record<TextCategory, CategoryUnits>;
    const patch: Record<string, unknown> = {
      title: `${input.school} ${input.grade} ${input.examTitle}`,
      school: input.school,
      grade: input.grade,
      exam_title: input.examTitle,
      exam_range: input.examRange,
      exam_start: input.examStartDate,
      exam_end: input.examEndDate,
      updated_on: updatedAt,
    };
    for (const cat of TEXT_CATEGORIES) {
      const raw = input.units[cat] ?? { name: "", units: [] };
      const cleanedList = cat === "모의고사" ? parseNumberRange(raw.units.join(",")) : raw.units.map((u) => u.trim()).filter(Boolean);
      cleanUnits[cat] = { name: raw.name, units: cleanedList };
      const prefix = CATEGORY_COLUMN_PREFIX[cat];
      patch[`${prefix}_name`] = raw.name;
      patch[`${prefix}_units`] = cleanedList.join(", ");
    }
    const resultBase = {
      school: input.school,
      grade: input.grade,
      examTitle: input.examTitle,
      examRange: input.examRange,
      examStartDate: input.examStartDate,
      examEndDate: input.examEndDate,
      units: cleanUnits,
      updatedAt,
    };

    const buildNotionProps = () => {
      const properties: any = {
        학교: { rich_text: [{ text: { content: input.school } }] },
        학년: { select: { name: input.grade } },
        시험명: { rich_text: [{ text: { content: input.examTitle } }] },
        시험범위: { rich_text: chunkRichText(input.examRange) },
        시험시작일: input.examStartDate ? { date: { start: input.examStartDate } } : { date: null },
        시험종료일: input.examEndDate ? { date: { start: input.examEndDate } } : { date: null },
        갱신일: { date: { start: updatedAt } },
      };
      for (const cat of TEXT_CATEGORIES) {
        const props = CATEGORY_PROPS[cat];
        properties[props.name] = { rich_text: [{ text: { content: cleanUnits[cat].name } }] };
        properties[props.units] = { rich_text: chunkRichText(cleanUnits[cat].units.join(", ")) };
      }
      return properties;
    };

    if (existing) {
      await pgPatchByNotionId("SCHOOL_EXAM_RANGE", existing.id, patch);
      fireAndForget("notion:upsertSchoolExamRange", async () => {
        const row = await pgGetByNotionId("SCHOOL_EXAM_RANGE", existing.id);
        const notionId = row?.notion_id as string | undefined;
        if (!notionId) return; // 아직 미러 전인 postgres-only 행 — best-effort라 그냥 건너뜀
        const updated = await notion.pages.update({ page_id: notionId, properties: buildNotionProps() });
        await dualWriteEntity("SCHOOL_EXAM_RANGE", updated);
      });
      return { ...resultBase, id: existing.id };
    }
    const row = await pgInsertRow("SCHOOL_EXAM_RANGE", patch);
    fireAndForget("notion:upsertSchoolExamRange", async () => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.SCHOOL_EXAM_RANGE } as any,
        properties: { 제목: { title: [{ text: { content: `${input.school} ${input.grade} ${input.examTitle}` } }] }, ...buildNotionProps() } as any,
      });
      await pgSetNotionId("SCHOOL_EXAM_RANGE", row.id, page.id);
    });
    return { ...resultBase, id: row.id };
  }
  const cleanUnits = {} as Record<TextCategory, CategoryUnits>;
  const properties: any = {
    학교: { rich_text: [{ text: { content: input.school } }] },
    학년: { select: { name: input.grade } },
    시험명: { rich_text: [{ text: { content: input.examTitle } }] },
    시험범위: { rich_text: chunkRichText(input.examRange) },
    시험시작일: input.examStartDate ? { date: { start: input.examStartDate } } : { date: null },
    시험종료일: input.examEndDate ? { date: { start: input.examEndDate } } : { date: null },
    갱신일: { date: { start: updatedAt } },
  };
  for (const cat of TEXT_CATEGORIES) {
    const raw = input.units[cat] ?? { name: "", units: [] };
    // 모의고사는 "18-45"처럼 번호 범위로 들어올 수 있어, 저장 전에 번호
    // 하나하나(21번, 22번 ...)로 펼쳐서 학생 시트에 그대로 병합될 수 있게 한다.
    const cleanedList = cat === "모의고사" ? parseNumberRange(raw.units.join(",")) : raw.units.map((u) => u.trim()).filter(Boolean);
    cleanUnits[cat] = { name: raw.name, units: cleanedList };
    const props = CATEGORY_PROPS[cat];
    properties[props.name] = { rich_text: [{ text: { content: raw.name } }] };
    properties[props.units] = { rich_text: chunkRichText(cleanedList.join(", ")) };
  }
  const resultBase = {
    school: input.school,
    grade: input.grade,
    examTitle: input.examTitle,
    examRange: input.examRange,
    examStartDate: input.examStartDate,
    examEndDate: input.examEndDate,
    units: cleanUnits,
    updatedAt,
  };
  if (existing) {
    const updated = await notion.pages.update({ page_id: existing.id, properties });
    await dualWriteEntity("SCHOOL_EXAM_RANGE", updated);
    return { ...resultBase, id: existing.id };
  }
  const page = await notion.pages.create({
    parent: { data_source_id: DB.SCHOOL_EXAM_RANGE } as any,
    properties: {
      제목: { title: [{ text: { content: `${input.school} ${input.grade} ${input.examTitle}` } }] },
      ...properties,
    } as any,
  });
  await dualWriteEntity("SCHOOL_EXAM_RANGE", page);
  return { ...resultBase, id: page.id };
}

// DB⑩의 카테고리별 "단원 틀"을 학생의 기존 텍스트에 병합한다 — 없는 단원만
// 새로 추가하고(steps/vocab은 빈 상태로 시작), 이미 있는 단원의 워크북
// 진도·단어암기·메모는 절대 건드리지 않는다. 중등은 교과서/부교재만,
// 고등은 교과서/부교재/모의고사/학교프린트 네 카테고리 모두 대상.
function mergeSchoolUnits(data: ExamPrepData, entry: SchoolExamRangeEntry | null): ExamPrepData {
  if (!entry) return data;
  if (data.level === "중등") {
    let textSources = data.middle.textSources;
    for (const cat of MIDDLE_TEXT_CATEGORIES) {
      const catUnits = entry.units[cat];
      if (!catUnits || catUnits.units.length === 0) continue;
      // 모의고사는 회차(연도)가 달라도 문항 번호가 겹치는 게 정상이므로
      // (예: 2025년 9월·2026년 9월 모두 21번), 같은 회차(catUnits.name =
      // detail) 안에서만 중복을 체크한다 — 카테고리 전체로 체크하면 이전
      // 회차에 이미 등록된 번호와 겹쳐 새 회차 항목이 통째로 스킵된다.
      const existingLabels = new Set(
        textSources.filter((t) => t.category === cat && t.detail === catUnits.name).map((t) => t.label)
      );
      const missing = catUnits.units.filter((u) => !existingLabels.has(u));
      if (missing.length === 0) continue;
      const added = missing.map((label) => ({ ...newMiddleTextSource(cat, label), detail: catUnits.name }));
      textSources = [...textSources, ...added];
    }
    // 중등 학교프린트는(고등과 달리) 단일 문자열 필드라 "없는 것만 추가"가
    // 불가능하다 — 이미 뭔가 적혀 있으면 절대 덮어쓰지 않고, 완전히
    // 비어있을 때만 학교 값으로 채운다.
    const printUnits = entry.units["학교프린트"];
    const schoolPrint =
      printUnits && printUnits.units.length > 0 && !data.middle.schoolPrint.trim()
        ? printUnits.units.join(", ")
        : data.middle.schoolPrint;
    if (textSources === data.middle.textSources && schoolPrint === data.middle.schoolPrint) return data;
    return { level: "중등", middle: { ...data.middle, textSources, schoolPrint } };
  }
  let textSources = data.high.textSources;
  for (const cat of TEXT_CATEGORIES) {
    const catUnits = entry.units[cat];
    if (!catUnits || catUnits.units.length === 0) continue;
    // 모의고사는 회차(연도)가 달라도 문항 번호가 겹치는 게 정상이므로
    // (예: 2025년 9월·2026년 9월 모두 21번), 같은 회차(catUnits.name =
    // detail) 안에서만 중복을 체크한다 — 카테고리 전체로 체크하면 이전
    // 회차에 이미 등록된 번호와 겹쳐 새 회차 항목이 통째로 스킵된다.
    const existingLabels = new Set(
      textSources.filter((t) => t.category === cat && t.detail === catUnits.name).map((t) => t.label)
    );
    const missing = catUnits.units.filter((u) => !existingLabels.has(u));
    if (missing.length === 0) continue;
    const added = missing.map((label) => ({ ...newTextSource(cat, label), detail: catUnits.name }));
    textSources = [...textSources, ...added];
  }
  if (textSources === data.high.textSources) return data;
  return { level: "고등", high: { ...data.high, textSources } };
}

// 워크북 9단계 체크는 학생마다 실제 진도가 달라서 학교 단위로 상시
// 동기화하지 않는다 — 대신 "다같이 여기까지 나갔다"는 순간 한 번, 그
// 단원을 이미 가진 다른 학생들에게 지금 체크 상태를 복사해준다(단원이
// 없는 학생은 건드리지 않음 — 그건 mergeSchoolUnits의 몫). 복사
// 이후엔 각자 시트에서 다시 자유롭게 개별 조정할 수 있다. staffName이
// 담당교사 목록에 없는 학생은 절대 건드리지 않는다 — 다른 선생님이 맡은
// 학생 진도를 실수로 바꾸는 일을 막기 위함.
export async function broadcastTextSourceSteps(input: {
  school: string;
  grade: string;
  excludeStudentId: string;
  category: TextCategory;
  label: string;
  steps: { label: string; done: boolean }[];
  staffName: string;
}): Promise<{ studentId: string; studentName: string }[]> {
  const entries = await getAllExamPrepEntries();
  const targets = entries.filter(
    (e) =>
      e.student.id !== input.excludeStudentId &&
      e.student.school === input.school &&
      e.student.grade === input.grade &&
      !!input.staffName &&
      e.teachers.includes(input.staffName)
  );
  const doneByLabel = new Map(input.steps.map((s) => [s.label, s.done]));
  const isPostgres = getDbProvider() === "postgres";

  const results = await Promise.all(
    targets.map(async (e) => {
      const data = e.data;
      const sources = data.level === "중등" ? data.middle.textSources : data.high.textSources;
      const idx = sources.findIndex((t) => t.category === input.category && t.label === input.label);
      if (idx === -1) return null; // 이 단원이 없는 학생은 건드리지 않음

      const nextSource: TextSource = {
        ...sources[idx],
        steps: sources[idx].steps.map((s) => (doneByLabel.has(s.label) ? { ...s, done: doneByLabel.get(s.label)! } : s)),
      };
      const nextSources = sources.map((t, i) => (i === idx ? nextSource : t));
      const nextData: ExamPrepData =
        data.level === "중등"
          ? { level: "중등", middle: { ...data.middle, textSources: nextSources } }
          : { level: "고등", high: { ...data.high, textSources: nextSources } };

      if (isPostgres) {
        await pgPatchByNotionId("EXAM_PREP", e.id, { exam_data: nextData, progress: computeProgress(nextData), updated_on: todayKST() });
        fireAndForget("notion:broadcastTextSourceSteps", () =>
          notion.pages.update({
            page_id: e.id,
            properties: {
              데이터: { rich_text: chunkRichText(JSON.stringify(nextData)) },
              진행률: { number: computeProgress(nextData) },
              갱신일: { date: { start: todayKST() } },
            },
          })
        );
      } else {
        const updatedPage = await notion.pages.update({
          page_id: e.id,
          properties: {
            데이터: { rich_text: chunkRichText(JSON.stringify(nextData)) },
            진행률: { number: computeProgress(nextData) },
            갱신일: { date: { start: todayKST() } },
          },
        });
        await dualWriteEntity("EXAM_PREP", updatedPage);
      }
      return { studentId: e.student.id, studentName: e.student.name };
    })
  );
  return results.filter((r): r is { studentId: string; studentName: string } => r !== null);
}

// 시험결과 입력/저장 — 기존 DB⑦시험성적에 이어서 기록한다(대시보드의
// "직전 학교시험 점수"/성적 추이 차트가 그대로 이 데이터를 함께 사용).
export async function createExamScore(input: {
  studentId: string;
  examName: string;
  subject?: string;
  score: number;
  date: string;
}) {
  if (getDbProvider() === "postgres") {
    const [studentRow, studentPgId] = await Promise.all([
      pgGetByNotionId("STUDENT", input.studentId),
      pgResolveRelationId("STUDENT", input.studentId),
    ]);
    const studentName = (studentRow?.name as string | undefined) ?? "-";
    const title = `${studentName} ${input.examName}`;
    const row = await pgInsertRow("EXAM_SCORE", {
      title,
      student_notion_ids: [input.studentId],
      student_id: studentPgId,
      exam_name: input.examName,
      subject: input.subject ?? null,
      score: input.score,
      exam_date: input.date,
    });
    fireAndForget("notion:createExamScore", async () => {
      const created = await notion.pages.create({
        parent: { data_source_id: DB.EXAM_SCORE } as any,
        properties: {
          제목: { title: [{ text: { content: title } }] },
          학생: { relation: [{ id: input.studentId }] },
          시험명: { rich_text: [{ text: { content: input.examName } }] },
          ...(input.subject ? { 과목: { select: { name: input.subject } } } : {}),
          점수: { number: input.score },
          날짜: { date: { start: input.date } },
        } as any,
      });
      await pgSetNotionId("EXAM_SCORE", row.id, created.id);
    });
    return;
  }
  const studentPage: any = await notion.pages.retrieve({ page_id: input.studentId });
  const studentName = getTitle(studentPage, "이름");
  const created = await notion.pages.create({
    parent: { data_source_id: DB.EXAM_SCORE } as any,
    properties: {
      제목: { title: [{ text: { content: `${studentName} ${input.examName}` } }] },
      학생: { relation: [{ id: input.studentId }] },
      시험명: { rich_text: [{ text: { content: input.examName } }] },
      ...(input.subject ? { 과목: { select: { name: input.subject } } } : {}),
      점수: { number: input.score },
      날짜: { date: { start: input.date } },
    } as any,
  });
  await dualWriteEntity("EXAM_SCORE", created);
}

// ---- 전날 결석자 → 보강 자동 요청 ----
// 결석 처리된 학생을 "보강" 유형 DB⑱ 항목으로 자동 옮겨주되, 이미 만든 적
// 있으면 다시 만들지 않는다. 제목에 결석일(YYYY-MM-DD)을 항상 박아 넣어서,
// 그 문자열이 제목에 포함돼 있는지로 중복 여부를 판단한다 — 별도 relation/
// checkbox 속성을 새로 만들지 않아도 되고(금정·사직 두 Notion 워크스페이스
// 스키마를 똑같이 안 건드려도 됨), 항상 Notion의 실제 상태를 그대로 조회해
// 판단하므로 별도로 "확인함" 플래그를 관리할 필요도 없다.
function makeupRequestTitle(studentName: string, absenceDate: string) {
  return `보강요청 - ${studentName} (${absenceDate} 결석)`;
}

async function findMakeupRequestForAbsence(studentId: string, absenceDate: string): Promise<{ id: string } | null> {
  if (branchCode()) {
    try {
      const rows = await pgQueryRaw(
        "TODO",
        `type=eq.${encodeURIComponent("보강")}&student_notion_ids=cs.{${encodeURIComponent(studentId)}}&title=ilike.${encodeURIComponent(`*(${absenceDate} 결석)*`)}`
      );
      const match = rows.find((r) => r.notion_id);
      return match ? { id: match.notion_id as string } : null;
    } catch (err) {
      console.error("findMakeupRequestForAbsence: postgres lookup failed, falling back to Notion", err instanceof Error ? err.message : String(err));
    }
  }
  const res = await notion.dataSources.query({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "유형", select: { equals: "보강" } },
        { property: "관련학생", relation: { contains: studentId } },
        { property: "제목", title: { contains: `(${absenceDate} 결석)` } },
      ],
    },
    page_size: 1,
  });
  return (res.results[0] as any) ?? null;
}

// 주어진 날짜(보통 "어제")에 출결이 "결석"으로 기록된 DB④ 일일기록을 모두
// 가져온다. 반/학생 relation만 뽑아 돌려주고, 이름 등 표시용 정보는 호출부가
// 배치 조회해서 붙인다.
async function getAbsentDailyRecords(date: string) {
  const records = await queryAllPages({
    data_source_id: DB.DAILY_RECORD,
    filter: {
      and: [
        { property: "날짜", date: { equals: date } },
        { property: "출결", select: { equals: "결석" } },
      ],
    },
  });
  return (records as any[])
    .map((r) => ({
      dailyRecordId: r.id as string,
      studentId: getRelationIds(r, "학생")[0] as string | undefined,
      classId: getRelationIds(r, "반")[0] as string | undefined,
    }))
    .filter((r): r is { dailyRecordId: string; studentId: string; classId: string | undefined } => !!r.studentId);
}

// 결석 학생의 보강요청에 "그날 수업한 내용"을 함께 담아 보강 담당자가
// 무엇을 가르쳐야 하는지 바로 알 수 있게 한다. 담당교사가 이미 그날 진도
// (DB③)를 저장해뒀으면 수업과목/진도/과제/다음시간테스트까지 모두 가져오고,
// 아직 저장 전(조교가 결석 체크인만 해둔 상태)이면 일일기록(DB④) 자체에
// 남아있는 진도내용만이라도 쓴다.
async function getDailyRecordLessonContent(dailyRecordId: string): Promise<string> {
  const daily: any = await notion.pages.retrieve({ page_id: dailyRecordId });
  const progressId = getRelationIds(daily, "반별진도원본")[0];
  if (progressId) {
    const progress: any = await notion.pages.retrieve({ page_id: progressId });
    const parts: string[] = [];
    const subjects = getMultiSelect(progress, "수업과목");
    if (subjects.length > 0) parts.push(`[수업과목] ${subjects.join(", ")}`);
    const progressText = getRichText(progress, "진도내용");
    if (progressText) parts.push(`[진도] ${progressText}`);
    const homework = getRichText(progress, "과제내용");
    if (homework) parts.push(`[과제] ${homework}`);
    const nextAssignment = getRichText(progress, "다음시간테스트");
    if (nextAssignment) parts.push(`[다음시간 테스트] ${nextAssignment}`);
    if (parts.length > 0) return parts.join("\n");
  }
  return getRichText(daily, "진도내용");
}

// 이미 그 학생의 그 결석일자 보강요청이 있으면 손대지 않고, 없으면 반의
// 담당교사(여러 명이면 그중 첫 번째)를 담당자로 지정해 새로 만든다 — 담당교사
// 이름이 직원 명단과 정확히 일치하지 않으면(오타 등) 담당자 없이 생성된다(다른 자동생성
// 경로들과 동일한 관대한 처리).
async function ensureMakeupRequestForAbsence(input: {
  studentId: string;
  studentName: string;
  classId?: string;
  className: string;
  teacherName: string;
  absenceDate: string;
  lessonContent?: string;
}) {
  const existing = await findMakeupRequestForAbsence(input.studentId, input.absenceDate);
  if (existing) {
    const ownerId = getRelationIds(existing, "담당자")[0];
    // 완료여부=true는 "취소(더 이상 보강 필요 없음)" 또는 이미 처리 완료를
    // 뜻하고, 시간이 채워져 있으면 이미 확정된 것이다 — 둘 다 더는 결석
    // 검토 팝업에 다시 이름이 뜨거나 재생성될 필요가 없는 "해결됨" 상태.
    const resolved = getCheckbox(existing, "완료여부") || getRichText(existing, "시간").trim() !== "";
    // 이미 만들어진 요청에 수업내용이 아직 비어있으면(이 기능이 생기기
    // 전에 만들어졌거나, 그때는 교사가 진도를 아직 저장하기 전이었던
    // 경우) 지금 값이 있으면 채워 넣는다 — 다른 필드는 건드리지 않는다.
    if (input.lessonContent && !getRichText(existing, "결석수업내용").trim()) {
      const updated = await notion.pages.update({
        page_id: existing.id,
        properties: { 결석수업내용: { rich_text: [{ text: { content: input.lessonContent } }] } } as any,
      });
      await dualWriteEntity("TODO", updated);
    }
    return { id: existing.id as string, created: false, ownerAssigned: !!ownerId, resolved };
  }
  const ownerId = input.teacherName ? await findStaffIdByName(input.teacherName) : null;
  const page = await notion.pages.create({
    parent: { data_source_id: DB.TODO } as any,
    properties: {
      제목: { title: [{ text: { content: makeupRequestTitle(input.studentName, input.absenceDate) } }] },
      유형: { select: { name: "보강" } },
      관련학생: { relation: [{ id: input.studentId }] },
      ...(input.classId ? { 관련반: { relation: [{ id: input.classId }] } } : {}),
      ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
      예정일: { date: { start: todayKST() } },
      시간: { rich_text: [] },
      메모: {
        rich_text: [
          {
            text: {
              content: `${input.absenceDate} ${input.className} 결석에 따라 자동 등록된 보강 요청입니다. 학생과 협의해 보강 일정(시간)을 확정해주세요.`,
            },
          },
        ],
      },
      ...(input.lessonContent ? { 결석수업내용: { rich_text: [{ text: { content: input.lessonContent } }] } } : {}),
      완료여부: { checkbox: false },
      우선순위: { select: { name: "보통" } },
    } as any,
  });
  await dualWriteEntity("TODO", page);
  return { id: page.id, created: true, ownerAssigned: !!ownerId, resolved: false };
}

export type AbsenceReviewItem = {
  dailyRecordId: string;
  studentId: string;
  studentName: string;
  school: string;
  grade: string | null;
  classId: string | undefined;
  className: string;
  date: string;
  makeupRequestId: string;
  ownerAssigned: boolean;
};

// 결석 체크 즉시(당일 포함) 또는 행정 로그인(대시보드 진입) 시 뜨는 "결석자
// 검토" 팝업의 데이터 소스. 조회하는 시점에 그날 결석자별 보강요청이 아직
// 없으면 그 자리에서 자동으로 만들어(=ensureMakeupRequestForAbsence) "결석자
// 명단이 자동으로 보강 명단으로 옮겨진다"는 요구를 충족하고, 담당교사/조교가
// 이후 로그인해 "오늘의 일정 > 보강"을 보면 이미 올라와 있는 상태가 된다.
//
// 보강요청이 이미 취소(완료 처리)됐거나 확정된(시간이 채워진) 학생, 그리고
// 담당교사가 이미 자동/수동으로 지정된 학생은 목록에서 뺀다 — 담당자가 이미
// 정해졌으면 더 검토할 게 없으므로, 팝업은 "담당자 미지정"처럼 실제 조치가
// 필요한 건만 계속 보여준다. 그래야 "취소하면 팝업에 이름이 다시 안 뜨고,
// 처리할 게 없어지면 팝업 자체가 닫히는" 동작이 된다. 취소를 완료여부=true로
// 표시하는 이유: Notion에서 실제로 지우면(보관 처리) 다음 조회 때 "요청이
// 없다"고 판단해 똑같은 요청을 즉시 다시 만들어버리기 때문에(같은 학생이
// 여전히 결석으로 남아있으므로), 실제 삭제 대신 "완료" 처리로 재생성을
// 막는다.
// 결석일자(YYYY-MM-DD)의 요일을 WEEKDAYS(["월",...,"일"]) 라벨로 변환.
function weekdayLabel(dateStr: string): string {
  const WEEKDAYS_KO = ["월", "화", "수", "목", "금", "토", "일"];
  const jsDay = new Date(`${dateStr}T00:00:00+09:00`).getDay(); // 0=일 ... 6=토
  return WEEKDAYS_KO[(jsDay + 6) % 7];
}

// 반 담당교사가 요일마다 다르면(dayTeachers) 그 결석일의 요일 담당교사를,
// 아니면 반 전체 담당교사(teachers) 중 첫 번째를 보강요청 담당자 후보로 쓴다.
function teacherNameForAbsence(cls: { teachers: string[]; dayTeachers: DayTeachers } | undefined, absenceDate: string): string {
  if (!cls) return "";
  const day = weekdayLabel(absenceDate);
  const periods = cls.dayTeachers[day];
  // 결석기록엔 몇 교시였는지가 없어 특정할 수 없으니, 그 요일에 지정된 교시들
  // 중 가장 이른 교시(1교시부터) 담당자를 대표로 쓴다.
  const firstPeriodTeacher = periods
    ? Object.entries(periods).sort((a, b) => Number(a[0]) - Number(b[0]))[0]?.[1]
    : undefined;
  return firstPeriodTeacher ?? cls.teachers[0] ?? "";
}

export async function getAbsenceReviewData(date: string): Promise<AbsenceReviewItem[]> {
  const absences = await getAbsentDailyRecords(date);
  if (absences.length === 0) return [];

  const [students, classes] = await Promise.all([searchStudents(""), listClasses()]);
  const studentMap = new Map(students.map((s) => [s.id, s]));
  const classMap = new Map(classes.map((c) => [c.id, c]));

  const items: AbsenceReviewItem[] = [];
  for (const a of absences) {
    const student = studentMap.get(a.studentId);
    const cls = a.classId ? classMap.get(a.classId) : undefined;
    const studentName = student?.name ?? "-";
    const className = cls ? stripClassSuffix(cls.name) : "-";
    const lessonContent = await getDailyRecordLessonContent(a.dailyRecordId);
    const result = await ensureMakeupRequestForAbsence({
      studentId: a.studentId,
      studentName,
      classId: a.classId,
      className,
      teacherName: teacherNameForAbsence(cls, date),
      absenceDate: date,
      lessonContent,
    });
    if (result.resolved || result.ownerAssigned) continue;
    items.push({
      dailyRecordId: a.dailyRecordId,
      studentId: a.studentId,
      studentName,
      school: student?.school ?? "",
      grade: student?.grade ?? null,
      classId: a.classId,
      className,
      date,
      makeupRequestId: result.id,
      ownerAssigned: result.ownerAssigned,
    });
  }
  return items;
}

// 팝업에서 "결석이 아니라 지각이었어요" 정정 — 출결을 지각으로 바로잡고,
// 그 결석을 근거로 자동 생성됐던 보강요청이 있다면 함께 취소한다(결석이
// 아니게 됐는데 보강요청만 덩그러니 남는 것을 막기 위함).
export async function correctAbsenceToLate(input: { dailyRecordId: string; studentId: string; date: string }) {
  if (getDbProvider() === "postgres") {
    await pgPatchByNotionId("DAILY_RECORD", input.dailyRecordId, { attendance: "지각" });
    fireAndForget("notion:correctAbsenceToLate", () =>
      notion.pages.update({ page_id: input.dailyRecordId, properties: { 출결: { select: { name: "지각" } } } as any })
    );
  } else {
    const updated = await notion.pages.update({
      page_id: input.dailyRecordId,
      properties: { 출결: { select: { name: "지각" } } } as any,
    });
    await dualWriteEntity("DAILY_RECORD", updated);
  }
  const existing = await findMakeupRequestForAbsence(input.studentId, input.date);
  if (existing) await deleteScheduleEntry(existing.id);
}

// ---- 보강/재시 시간 확정 현황 ----
// "시간"이 비어있으면 아직 학생/학부모와 협의해 실제 보강·재시 시간을
// 확정하지 못한 상태로 본다(예정일만 임시로 잡아둔 상태). 새 Notion
// 속성을 추가하지 않고 이미 있는 시간 필드의 빈 값 자체를 "미확정" 신호로
// 재사용한다 — 확정되면(예정일·시간을 실제 값으로 채우면) 그 날짜의
// "오늘의 일정 > 보강/재시"에 자동으로 뜬다(getTodaySchedule이 예정일로만
// 조회하므로 별도 처리가 필요 없음).
export type MakeupScheduleItem = {
  id: string;
  type: string;
  studentName: string;
  className: string;
  ownerName: string;
  date: string | null;
  time: string;
  memo: string;
  // 결석 당시 그 반에서 수업한 내용(수업과목/진도/과제/다음시간테스트) —
  // "보강" 유형에서만 채워지고, 없으면 빈 문자열.
  lessonContent: string;
  confirmed: boolean;
};

// staffId를 주면 그 담당자에게 배정된 것만, 안 주면(행정/원장 전체 현황)
// 전체를 돌려준다.
export async function getMakeupScheduleStatus(opts: { staffId?: string } = {}): Promise<MakeupScheduleItem[]> {
  if (getDbProvider() === "postgres") {
    const filterExpr = [
      `type=in.(${encodeURIComponent("보강")},${encodeURIComponent("재시")})`,
      `complete=eq.false`,
      opts.staffId ? `staff_notion_ids=cs.{${encodeURIComponent(opts.staffId)}}` : null,
    ]
      .filter(Boolean)
      .join("&");
    const records = (await pgQueryRaw("TODO", filterExpr)).filter(pgNotArchived);
    if (records.length === 0) return [];
    const [students, classes, staffList] = await Promise.all([searchStudents(""), listClasses(), listStaff()]);
    const studentMap = new Map(students.map((s) => [s.id, s]));
    const classMap = new Map(classes.map((c) => [c.id, c]));
    const staffMap = new Map(staffList.map((s) => [s.id, s.name]));
    return records.map((r) => {
      const studentId = (r.student_notion_ids as string[] | undefined)?.[0];
      const classId = (r.class_notion_ids as string[] | undefined)?.[0];
      const ownerId = (r.staff_notion_ids as string[] | undefined)?.[0];
      const cls = classId ? classMap.get(classId) : undefined;
      const time = (r.time_text as string) ?? "";
      return {
        id: (r.notion_id as string | null) ?? (r.id as string),
        type: (r.type as string) ?? "보강",
        studentName: (studentId && studentMap.get(studentId)?.name) || "-",
        className: cls ? stripClassSuffix(cls.name) : "-",
        ownerName: (ownerId && staffMap.get(ownerId)) || "미배정",
        date: (r.due_date as string | null) ?? null,
        time,
        memo: (r.memo as string) ?? "",
        lessonContent: (r.absence_lesson as string) ?? "",
        confirmed: time.trim() !== "",
      };
    });
  }
  const filters: any[] = [
    {
      or: [
        { property: "유형", select: { equals: "보강" } },
        { property: "유형", select: { equals: "재시" } },
      ],
    },
    { property: "완료여부", checkbox: { equals: false } },
  ];
  if (opts.staffId) filters.push({ property: "담당자", relation: { contains: opts.staffId } });

  const records = await queryAllPages({ data_source_id: DB.TODO, filter: { and: filters } });
  if (records.length === 0) return [];

  const [students, classes, staffList] = await Promise.all([searchStudents(""), listClasses(), listStaff()]);
  const studentMap = new Map(students.map((s) => [s.id, s]));
  const classMap = new Map(classes.map((c) => [c.id, c]));
  const staffMap = new Map(staffList.map((s) => [s.id, s.name]));

  return (records as any[]).map((r) => {
    const studentId = getRelationIds(r, "관련학생")[0];
    const classId = getRelationIds(r, "관련반")[0];
    const ownerId = getRelationIds(r, "담당자")[0];
    const cls = classId ? classMap.get(classId) : undefined;
    const time = getRichText(r, "시간");
    return {
      id: r.id as string,
      type: getSelect(r, "유형") ?? "보강",
      studentName: (studentId && studentMap.get(studentId)?.name) || "-",
      className: cls ? stripClassSuffix(cls.name) : "-",
      ownerName: (ownerId && staffMap.get(ownerId)) || "미배정",
      date: getDate(r, "예정일"),
      time,
      memo: getRichText(r, "메모"),
      lessonContent: getRichText(r, "결석수업내용"),
      confirmed: time.trim() !== "",
    };
  });
}

// ---------------------------------------------------------------------------
// AI 업무운영 시스템(섹션4~14) — 새 DB를 만들지 않고 기존 DB.TODO를 그대로
// 쓴다. "유형" select에 새 값(TASK_TYPE_LABELS)을 추가하고, 결과값/긴급여부/
// 원장확인/상위업무/업무풀 속성만 더해 보강/재시/클리닉과 같은 테이블을
// 공유한다. 이 속성들은 운영 Notion에 사전에 추가되어 있어야 한다
// (app/api/admin/setup/route.ts 참고).
// ---------------------------------------------------------------------------

export type TaskRecord = {
  id: string;
  type: TaskType | null;
  typeLabel: string;
  title: string;
  studentId: string | null;
  studentName: string;
  ownerId: string | null;
  ownerName: string;
  date: string | null;
  time: string;
  note: string;
  priority: string | null;
  done: boolean;
  outcome: string;
  urgent: boolean;
  directorAck: boolean;
  pool: boolean;
  parentTaskId: string | null;
  classId: string | null;
  className: string;
  // 진행상태/이력(postgres: tasks.source_payload.workflow, lib/tasks.ts TaskWorkflow).
  status?: TaskStatus;
  createdAt?: string | null;
  createdBy?: string;
  assignedVia?: TaskWorkflow["assignedVia"] | null;
  assignedAt?: string | null;
  startedAt?: string | null;
  startedByName?: string;
  completedAt?: string | null;
  completedByName?: string;
  // 업무 Pool(유형에서 결정)·선행 업무·관련 자료 링크
  poolKind?: TaskPool;
  poolKindLabel?: string;
  dependsOn?: string[];
  blocked?: boolean;
  refs?: TaskRef[];
};

function mapTaskPage(
  p: any,
  studentNames: Map<string, string>,
  staffNames: Map<string, string>,
  classNames?: Map<string, string>
): TaskRecord {
  const studentId = getRelationIds(p, "관련학생")[0] ?? null;
  const ownerId = getRelationIds(p, "담당자")[0] ?? null;
  const classId = getRelationIds(p, "관련반")[0] ?? null;
  const typeLabel = getSelect(p, "유형") ?? "";
  return {
    id: p.id,
    type: taskTypeFromLabel(typeLabel),
    typeLabel,
    title: getTitle(p, "제목"),
    studentId,
    studentName: studentId ? studentNames.get(studentId) ?? "-" : "-",
    ownerId,
    ownerName: ownerId ? staffNames.get(ownerId) ?? "-" : "",
    date: getDate(p, "예정일"),
    time: getRichText(p, "시간"),
    note: getRichText(p, "메모"),
    priority: getSelect(p, "우선순위"),
    done: getCheckbox(p, "완료여부"),
    outcome: getRichText(p, "결과값"),
    urgent: getCheckbox(p, "긴급여부"),
    directorAck: getCheckbox(p, "원장확인"),
    pool: getCheckbox(p, "업무풀"),
    parentTaskId: getRelationIds(p, "상위업무")[0] ?? null,
    classId,
    className: classId ? classNames?.get(classId) ?? "" : "",
    status: taskStatusOf({ done: getCheckbox(p, "완료여부"), ownerId }),
    createdAt: (p.created_time as string | undefined) ?? null,
  };
}

// TODO DB는 보강/재시/클리닉 등 기존 유형과 공유하므로, "새 업무유형"만
// 골라내려면 항상 이 OR 필터를 같이 건다.
function taskTypeOrFilter() {
  return TASK_TYPE_LABEL_LIST.map((label) => ({ property: "유형" as const, select: { equals: label } }));
}

// 자연어 복수 업무 생성(섹션3)의 저장 담당. 담당자는 AI가 아니라 routeTask()
// (근무시간/반담당 기준 결정론적 규칙)가 정한다 — AI는 문장을 업무 목록으로
// 나누는 해석만 담당한다(섹션3 요구사항).
//
// preloaded: 유일한 호출부인 runCreateTasksCommand(lib/nl-input.ts)가 같은
// 요청 안에서 이미 getNlRoster()로 staff/classes/전교생을 불러온 뒤라서,
// 여기서 listStaff/listClasses/studentNameMap을 또 부르면 완전히 같은
// 데이터를 왕복 조회만 한 번 더 하는 것([nl-timing] 계측으로 확인된 중복
// 조회, staff.md PART 3). 넘겨받은 게 있으면 그걸 쓰고, 없으면(다른 호출부가
// 생기거나 테스트에서 직접 부를 때) 기존처럼 자체 조회한다 — 동작은
// 그대로, 조회 횟수만 줄인다.
export async function createTasks(
  inputs: NewTaskInput[],
  preloaded?: {
    staff: Awaited<ReturnType<typeof listStaff>>;
    classes: Awaited<ReturnType<typeof listClasses>>;
    studentNames: Map<string, string>;
  }
): Promise<{ id: string; type: TaskType; ownerId: string | null; pool: boolean }[]> {
  if (inputs.length === 0) return [];

  if (getDbProvider() === "postgres") {
    mark("createTasks:before_deps");
    // "완료 안 된 업무 개수로 담당자 배정 fairness를 판단" — 예전엔 Notion
    // TODO db를 매번 다시 조회했다. 2026-09-19 실사고("암기확인" select
    // 옵션이 Notion TODO db에 없어 write가 그대로 500으로 터짐, staff.md
    // PART 8)로 "새 업무 유형은 Notion select에 옵션이 있어야만 저장된다"는
    // 전제 자체가 깨져 있다는 게 드러났다 — Postgres tasks.type은 제약 없는
    // text 컬럼이라 이 문제 자체가 없다. existingOpen도 Postgres에서 읽어
    // Notion 의존을 없앤다.
    const [staffList, classes, existingOpen, names] = await Promise.all([
      preloaded ? Promise.resolve(preloaded.staff) : listStaff(),
      preloaded ? Promise.resolve(preloaded.classes) : listClasses(),
      pgQueryRaw("TODO", "complete=eq.false"),
      preloaded ? Promise.resolve(preloaded.studentNames) : studentNameMap(),
    ]);
    mark("createTasks:after_deps");

    const openCounts = new Map<string, number>();
    for (const row of existingOpen) {
      if (!TASK_TYPE_LABEL_LIST.includes(row.type as string)) continue;
      const ownerId = row.staff_id as string | null;
      if (ownerId) openCounts.set(ownerId, (openCounts.get(ownerId) ?? 0) + 1);
    }
    const candidates: StaffCandidate[] = staffList.map((s) => ({
      id: s.id,
      name: s.name,
      role: s.role,
      workHours: s.workHours,
      openTaskCount: openCounts.get(s.id) ?? 0,
    }));
    const classInfos: ClassInfo[] = classes.map((c) => ({ id: c.id, studentIds: c.studentIds, assistantIds: c.assistantIds }));

    const nowIso = new Date().toISOString();
    const today = todayKST();
    const nowTime = nowTimeKST();
    const planned = inputs.map((input) => {
      // 담당자 직접 지정 > (학생 특정 실패 시) 강제 업무풀 > routeTask 자동배정.
      // 직접 지정이 아니면 전부 "조교 업무풀 경유"로 보고 pool=true를 남긴다
      // (listPoolTasks는 담당자가 비어있는 것만 보여주므로, 자동배정된 업무가
      // 풀 목록에 다시 뜨지는 않는다). 자동배정할 사람이 없으면 유형과
      // 무관하게 풀에 남겨 나중에 autoAssignPoolTasks/직접 가져가기로 처리한다.
      const direct = input.ownerId && staffList.some((s) => s.id === input.ownerId) ? input.ownerId : null;
      const route = direct
        ? ({ assigned: true, staffId: direct, reason: "direct" } as const)
        : input.forcePool
          ? ({ assigned: false, pool: true } as const)
          : routeTask(
              // 시간 없는 "오늘" 업무는 지금 근무 중인지로 판단한다 — 빈 시간은
              // isStaffWorkingAt에서 "항상 근무"로 취급돼, 퇴근/휴무 조교에게도
              // 배정되던 문제를 막는다. 그런 사람이 없으면 조교 업무풀에 남는다.
              {
                type: input.type,
                studentId: input.studentId,
                date: input.date,
                time: input.time || (input.date === today ? nowTime : ""),
                classIds: input.classIds,
                hasPendingDependency: (input.dependsOn ?? []).length > 0,
              },
              { staff: candidates, classes: classInfos }
            );
      const ownerId = route.assigned ? route.staffId : null;
      if (ownerId) {
        const c = candidates.find((c) => c.id === ownerId);
        if (c) c.openTaskCount += 1;
      }
      const poolFlag = !direct;
      const workflow: TaskWorkflow = {
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),
        ...(input.sourceRecordId ? { sourceRecordId: input.sourceRecordId } : {}),
        // 선후관계는 생성 시점에 함께 기록한다(생성 후 따로 쓰면 그 사이 가져가기가 가능해짐).
        ...(input.dependsOn && input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
        ...(poolFlag ? { pooledAt: nowIso } : {}),
        ...(route.assigned
          ? { assignedVia: direct ? "direct" : "auto", assignedAt: nowIso, assignReason: route.reason }
          : {}),
      };
      const studentIds = input.studentIds && input.studentIds.length > 0 ? input.studentIds : input.studentId ? [input.studentId] : [];
      const studentName = input.studentId ? names.get(input.studentId) ?? "" : "";
      const studentNamesJoined = studentIds.map((id) => names.get(id) ?? "").filter(Boolean).join(",");
      const label = TASK_TYPE_LABELS[input.type];
      return { input, ownerId, poolFlag, workflow, studentIds, studentName: studentName || studentNamesJoined, label };
    });

    mark("createTasks:before_notion_create");
    const results = await Promise.all(
      planned.map(async ({ input, ownerId, poolFlag, workflow, studentIds, studentName, label }) => {
        const parentTaskId = input.parentTaskId ? await pgResolveRelationId("TODO", input.parentTaskId) : null;
        const row = await pgInsertRow("TODO", {
          title: `${label}${studentName ? " - " + studentName : ""}`,
          type: label,
          staff_id: ownerId,
          staff_notion_ids: ownerId ? [ownerId] : [],
          student_notion_ids: studentIds,
          class_notion_ids: input.classIds ?? [],
          due_date: input.date,
          time_text: input.time,
          memo: input.content || null,
          complete: false,
          priority: input.priority ?? "보통",
          pool: poolFlag,
          parent_task_id: parentTaskId,
          parent_task_notion_ids: input.parentTaskId ? [input.parentTaskId] : [],
          source_payload: { workflow },
        });
        console.log("[postgres-primary] createTasks: postgres write ok", { id: row.id, type: label });
        fireAndForget("notion:createTasks", async () => {
          const page = await notion.pages.create({
            parent: { data_source_id: DB.TODO } as any,
            properties: {
              제목: { title: [{ text: { content: `${label}${studentName ? " - " + studentName : ""}` } }] },
              유형: { select: { name: label } },
              ...(studentIds[0] ? { 관련학생: { relation: [{ id: studentIds[0] }] } } : {}),
              ...(input.classIds?.[0] ? { 관련반: { relation: [{ id: input.classIds[0] }] } } : {}),
              ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
              예정일: { date: { start: input.date } },
              시간: { rich_text: [{ text: { content: input.time } }] },
              ...(input.content ? { 메모: { rich_text: chunkRichText(input.content) } } : {}),
              완료여부: { checkbox: false },
              우선순위: { select: { name: input.priority ?? "보통" } },
              업무풀: { checkbox: poolFlag },
              ...(input.parentTaskId ? { 상위업무: { relation: [{ id: input.parentTaskId }] } } : {}),
            } as any,
          });
          await pgSetNotionId("TODO", row.id, page.id);
          console.log("[postgres-primary] createTasks: notion mirror synced", { id: row.id, notionId: page.id });
        });
        // 반환값 pool은 기존 의미(= 지금 담당자 없이 업무풀에 남아있음)를 유지한다.
        return { id: row.id, type: input.type, ownerId, pool: !ownerId };
      })
    );
    mark("createTasks:after_dualwrite");
    return results;
  }

  mark("createTasks:before_deps");
  const [staffList, classes, existingOpen, names] = await Promise.all([
    preloaded ? Promise.resolve(preloaded.staff) : listStaff(),
    preloaded ? Promise.resolve(preloaded.classes) : listClasses(),
    queryAllPages({
      data_source_id: DB.TODO,
      filter: { and: [{ property: "완료여부", checkbox: { equals: false } }, { or: taskTypeOrFilter() }] },
    }),
    preloaded ? Promise.resolve(preloaded.studentNames) : studentNameMap(),
  ]);
  mark("createTasks:after_deps");

  const openCounts = new Map<string, number>();
  for (const p of existingOpen as any[]) {
    const ownerId = getRelationIds(p, "담당자")[0];
    if (ownerId) openCounts.set(ownerId, (openCounts.get(ownerId) ?? 0) + 1);
  }
  const candidates: StaffCandidate[] = staffList.map((s) => ({
    id: s.id,
    name: s.name,
    role: s.role,
    workHours: s.workHours,
    openTaskCount: openCounts.get(s.id) ?? 0,
  }));
  const classInfos: ClassInfo[] = classes.map((c) => ({ id: c.id, studentIds: c.studentIds, assistantIds: c.assistantIds }));

  // 1단계: 담당자 배정(routeTask)만 순서대로 결정한다 — 같은 배치 안에서
  // 여러 업무가 한 사람에게 몰리지 않도록 candidates[].openTaskCount를
  // 누적해야 하므로 이 부분은 I/O 없이 순서 보장이 필요하다(입력 순서와
  // 배정 결과가 바뀌면 안 됨).
  const planned = inputs.map((input) => {
    const direct = input.ownerId && staffList.some((s) => s.id === input.ownerId) ? input.ownerId : null;
    const route = direct
      ? ({ assigned: true, staffId: direct } as const)
      : input.forcePool
      ? ({ assigned: false, pool: true } as const)
      : routeTask(
          { type: input.type, studentId: input.studentId, date: input.date, time: input.time },
          { staff: candidates, classes: classInfos }
        );
    const ownerId = route.assigned ? route.staffId : null;
    if (ownerId) {
      const c = candidates.find((c) => c.id === ownerId);
      if (c) c.openTaskCount += 1;
    }
    const poolFlag = !route.assigned;
    const studentName = input.studentId ? names.get(input.studentId) ?? "" : "";
    const label = TASK_TYPE_LABELS[input.type];
    return { input, ownerId, poolFlag, studentName, label };
  });

  // 2단계: 실제 Notion 쓰기(생성 + dual-write)는 서로 독립적이므로(각자
  // 다른 TODO 페이지) 병렬로 실행한다 — 이전에는 for-loop 안에서 한 건씩
  // 순차 실행돼 업무 개수만큼 왕복시간이 선형으로 늘었다(staff.md PART 3).
  // dualWriteEntity는 페이지별로 독립이라 동시 실행해도 안전하다(공유
  // 상태 없음, 실패 시 자체 재시도/기록).
  mark("createTasks:before_notion_create");
  const results = await Promise.all(
    planned.map(async ({ input, ownerId, poolFlag, studentName, label }) => {
      const page = await notion.pages.create({
        parent: { data_source_id: DB.TODO } as any,
        properties: {
          제목: { title: [{ text: { content: `${label}${studentName ? " - " + studentName : ""}` } }] },
          유형: { select: { name: label } },
          ...(input.studentId ? { 관련학생: { relation: [{ id: input.studentId }] } } : {}),
          ...(input.classIds?.[0] ? { 관련반: { relation: [{ id: input.classIds[0] }] } } : {}),
          ...(ownerId ? { 담당자: { relation: [{ id: ownerId }] } } : {}),
          예정일: { date: { start: input.date } },
          시간: { rich_text: [{ text: { content: input.time } }] },
          ...(input.content ? { 메모: { rich_text: chunkRichText(input.content) } } : {}),
          완료여부: { checkbox: false },
          우선순위: { select: { name: input.priority ?? "보통" } },
          업무풀: { checkbox: poolFlag },
          ...(input.parentTaskId ? { 상위업무: { relation: [{ id: input.parentTaskId }] } } : {}),
        } as any,
      });
      await dualWriteEntity("TODO", page);
      return { id: page.id, type: input.type, ownerId, pool: poolFlag };
    })
  );
  mark("createTasks:after_dualwrite");
  return results;
}

// 자연어 입력의 "확인해줘" 계열 질의(예: "OO 결석 입력했음 확인해줘")를 위한
// 순수 조회 — 새 기록을 만들지 않고 특정 학생의 특정 날짜 출결만 읽어온다.
// daily_records 읽기 전체(getStudentDailyRecords 등)는 아직 Notion 경로가
// 남아있지만(staff.md PART 6/7 "남은 READ" 목록), 이 조회는 그 무거운
// 경로 전체를 옮기지 않고 필요한 딱 한 컬럼만 최소 범위로 새로 만든 것 —
// Postgres에서만 지원한다(운영은 항상 postgres provider).
export async function getAttendanceOnDate(
  studentId: string,
  date: string
): Promise<{ hasRecord: boolean; attendance: string | null } | null> {
  if (getDbProvider() !== "postgres") return null;
  const enc = encodeURIComponent(studentId);
  const rows = await pgQueryRaw("DAILY_RECORD", `record_date=eq.${date}&student_notion_ids=cs.{${enc}}`);
  if (rows.length === 0) return { hasRecord: false, attendance: null };
  return { hasRecord: true, attendance: (rows[0].attendance as string | null) ?? null };
}

export async function listMyTasks(staffId: string): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListMyTasks(staffId, names, staffMap, classMap) as unknown as TaskRecord[];
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "담당자", relation: { contains: staffId } },
        { property: "완료여부", checkbox: { equals: false } },
        { or: taskTypeOrFilter() },
      ],
    },
  });
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return (records as any[]).map((p) => mapTaskPage(p, names, staffMap, classMap));
}

// 관리자용 "담당자별 전체 현황"(원장/행정 전용, /director/tasks) — 담당자
// 유무와 무관하게 branch 안의 미완료 AI 업무 13종 전체를 돌려준다. 호출부
// (TaskBoardClient)가 ownerId로 그룹핑해 담당자별 미완료/긴급/지연 건수를
// 계산한다. listMyTasks/listPoolTasks와 동일한 AI_TASK_TYPE_LABELS 필터,
// 새 쿼리/화면일 뿐 새 스키마는 없다.
export async function listAllOpenTasks(): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListAllOpenTasks(names, staffMap, classMap) as unknown as TaskRecord[];
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: { and: [{ property: "완료여부", checkbox: { equals: false } }, { or: taskTypeOrFilter() }] },
  });
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return (records as any[]).map((p) => mapTaskPage(p, names, staffMap, classMap));
}

export async function listPoolTasks(): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListPoolTasks(names, staffMap, classMap) as unknown as TaskRecord[];
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "업무풀", checkbox: { equals: true } },
        { property: "완료여부", checkbox: { equals: false } },
      ],
    },
  });
  const open = (records as any[]).filter((p) => getRelationIds(p, "담당자").length === 0);
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return open.map((p) => mapTaskPage(p, names, staffMap, classMap));
}

// 동시에 두 직원이 같은 공용업무를 가져가지 못하게 막는다(섹션6). Notion API에는
// 트랜잭션/조건부 업데이트가 없어 완벽한 원자성은 아니지만, 가져가기 직전에
// 담당자가 비어있는지 다시 확인한 뒤에만 배정해 클릭 사이의 왕복 지연 동안
// 다른 사람이 먼저 가져간 경우는 확실히 걸러낸다.
export async function claimTask(taskId: string, staffId: string): Promise<{ ok: boolean; message?: string }> {
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("TODO", taskId);
    if (!row) return { ok: false, message: "업무를 찾을 수 없습니다." };
    if ((row.staff_notion_ids as string[] | null)?.length) {
      return { ok: false, message: "이미 다른 직원이 가져간 업무입니다." };
    }
    // 선행 업무가 끝나기 전에는 가져갈 수 없다(서버에서 차단 — 화면 버튼과 무관).
    const waiting = await pendingDependencies(row);
    if (waiting.length > 0) return { ok: false, message: `먼저 끝나야 하는 업무가 있습니다: ${waiting.join(", ")}` };
    const staffPgId = await pgResolveRelationId("STAFF", staffId);
    // 담당자가 "여전히 비어있고 미완료일 때만" 한 번의 PATCH로 가져간다 — 동시에 두 명이
    // 눌러도 DB에서 한 명만 성공한다(바뀐 행 0개면 다른 사람이 먼저 가져간 것).
    const changed = await pgPatchWhere("TODO", taskId, UNASSIGNED_OPEN_FILTER, {
      staff_notion_ids: [staffId],
      staff_id: staffPgId,
      source_payload: mergeWorkflow(row, { assignedVia: "claim", assignedAt: new Date().toISOString() }),
    });
    if (changed === 0) return { ok: false, message: "이미 다른 직원이 가져간 업무입니다." };
    fireAndForget("notion:claimTask", () =>
      notion.pages.update({ page_id: taskId, properties: { 담당자: { relation: [{ id: staffId }] } } as any })
    );
    return { ok: true };
  }
  const page: any = await notion.pages.retrieve({ page_id: taskId });
  if (getRelationIds(page, "담당자").length > 0) {
    return { ok: false, message: "이미 다른 직원이 가져간 업무입니다." };
  }
  const updated = await notion.pages.update({ page_id: taskId, properties: { 담당자: { relation: [{ id: staffId }] } } as any });
  await dualWriteEntity("TODO", updated);
  return { ok: true };
}

// tasks.source_payload.workflow에 이력 필드를 병합한다(나머지 source_payload —
// archived 등 — 는 그대로 보존). row는 방금 읽은 tasks 행.
function mergeWorkflow(row: Record<string, unknown> | null, patch: TaskWorkflow): Record<string, unknown> {
  const payload = ((row?.source_payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  const workflow = (payload.workflow as TaskWorkflow | undefined) ?? {};
  return { ...payload, workflow: { ...workflow, ...patch } };
}

// 담당자 없음 + 미완료 — 가져가기/자동배정의 원자적 조건.
const UNASSIGNED_OPEN_FILTER = `staff_notion_ids=eq.${encodeURIComponent("{}")}&complete=eq.false`;

// 선행 업무(workflow.dependsOn) 중 아직 안 끝난 것들의 이름. 없으면 [].
async function pendingDependencies(row: Record<string, unknown>): Promise<string[]> {
  const deps = ((row.source_payload as { workflow?: TaskWorkflow } | null)?.workflow?.dependsOn ?? []).filter(Boolean);
  const waiting: string[] = [];
  for (const id of deps) {
    const dep = await pgGetByNotionId("TODO", id);
    if (dep && pgNotArchived(dep) && !dep.complete) waiting.push(String(dep.title ?? dep.type ?? "선행 업무"));
  }
  return waiting;
}

// 업무 id로 아직 안 끝난 선행 업무 이름들(완료 API 등 라우트에서 쓰는 서버 측 차단용).
export async function pendingDependenciesForTask(taskId: string): Promise<string[]> {
  if (getDbProvider() !== "postgres") return [];
  const row = await pgGetByNotionId("TODO", taskId);
  return row ? pendingDependencies(row) : [];
}

// 같은 입력에서 "A 하고 B"처럼 순서가 있는 업무 — B.workflow.dependsOn에 A를 기록한다.
export async function setTaskDependency(taskPgId: string, dependsOnPgId: string): Promise<void> {
  if (getDbProvider() !== "postgres") return;
  const row = await pgGetByNotionId("TODO", taskPgId);
  if (!row) return;
  const wf = ((row.source_payload as { workflow?: TaskWorkflow } | null)?.workflow ?? {}) as TaskWorkflow;
  const dependsOn = Array.from(new Set([...(wf.dependsOn ?? []), dependsOnPgId]));
  await pgPatchById("TODO", row.id as string, { source_payload: mergeWorkflow(row, { dependsOn }) });
}

// 조교 "진행 시작" — 담당자가 비어있으면(업무풀) 먼저 가져가기와 같은 검사로
// 자기에게 배정한 뒤 시작 시각을 남긴다. 다른 사람 업무는 시작할 수 없다.
// 상태 정본: 완료=tasks.complete, 진행중=workflow.startedAt(새 컬럼 없음).
export async function startTask(taskId: string, staffId: string): Promise<{ ok: boolean; message?: string }> {
  if (getDbProvider() !== "postgres") return { ok: false, message: "진행 상태 기록은 Postgres 모드에서만 지원합니다." };
  const row = await pgGetByNotionId("TODO", taskId);
  if (!row) return { ok: false, message: "업무를 찾을 수 없습니다." };
  if (row.complete) return { ok: false, message: "이미 완료된 업무입니다." };
  const owners = (row.staff_notion_ids as string[] | null) ?? [];
  if (owners.length > 0 && !owners.includes(staffId)) return { ok: false, message: "다른 직원에게 배정된 업무입니다." };
  const waiting = await pendingDependencies(row);
  if (waiting.length > 0) return { ok: false, message: `먼저 끝나야 하는 업무가 있습니다: ${waiting.join(", ")}` };
  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = {
    source_payload: mergeWorkflow(row, {
      startedAt: nowIso,
      startedBy: staffId,
      ...(owners.length === 0 ? { assignedVia: "claim", assignedAt: nowIso } : {}),
    }),
  };
  if (owners.length === 0) {
    patch.staff_notion_ids = [staffId];
    patch.staff_id = await pgResolveRelationId("STAFF", staffId);
    const changed = await pgPatchWhere("TODO", taskId, UNASSIGNED_OPEN_FILTER, patch);
    if (changed === 0) return { ok: false, message: "이미 다른 직원이 가져간 업무입니다." };
    fireAndForget("notion:startTask", () =>
      notion.pages.update({ page_id: taskId, properties: { 담당자: { relation: [{ id: staffId }] } } as any })
    );
    return { ok: true };
  }
  await pgPatchByNotionId("TODO", taskId, patch);
  return { ok: true };
}

// 업무풀에 남아있는(담당자 없음) 오늘/지연 업무를 지금 근무 중인 조교/행정에게
// 자동 배정한다. 배정 규칙은 생성 시와 같은 routeTask(반 담당조교 우선 →
// 근무 중 → 미완료 업무 적은 순)를 현재 KST 시각 기준으로 다시 돌리는 것뿐 —
// 새 기준을 만들지 않는다. 마감(예정일/시간)이 이른 업무부터 배정해 급한
// 업무가 먼저 사람을 잡게 한다. 내일 이후 업무는 그날 근무자에게 가도록 둔다.
// /director/tasks 로드 시 호출(별도 cron 없음). 실패해도 화면은 계속 뜬다.
export async function autoAssignPoolTasks(): Promise<{ id: string; typeLabel: string; studentName: string; ownerId: string; ownerName: string }[]> {
  if (getDbProvider() !== "postgres") return [];
  const today = todayKST();
  const now = nowTimeKST();
  const poolRows = (await pgQueryRaw("TODO", "complete=eq.false&pool=eq.true"))
    .filter(pgNotArchived)
    .filter((r) => TASK_TYPE_LABEL_LIST.includes(r.type as string))
    .filter((r) => ((r.staff_notion_ids as string[] | null) ?? []).length === 0)
    .filter((r) => !r.due_date || (r.due_date as string) <= today)
    .sort((a, b) =>
      String(a.due_date ?? "").localeCompare(String(b.due_date ?? "")) ||
      String(a.time_text || "99:99").localeCompare(String(b.time_text || "99:99"))
    );
  if (poolRows.length === 0) return [];

  const [staffList, classes, openRows, names] = await Promise.all([
    listStaff(),
    listClasses(),
    pgQueryRaw("TODO", "complete=eq.false"),
    pgStudentNameMap(),
  ]);
  const openCounts = new Map<string, number>();
  for (const r of openRows) {
    if (!TASK_TYPE_LABEL_LIST.includes(r.type as string)) continue;
    const owner = (r.staff_notion_ids as string[] | null)?.[0];
    if (owner) openCounts.set(owner, (openCounts.get(owner) ?? 0) + 1);
  }
  const candidates: StaffCandidate[] = staffList.map((s) => ({
    id: s.id,
    name: s.name,
    role: s.role,
    workHours: s.workHours,
    openTaskCount: openCounts.get(s.id) ?? 0,
  }));
  const classInfos: ClassInfo[] = classes.map((c) => ({ id: c.id, studentIds: c.studentIds, assistantIds: c.assistantIds }));
  const staffName = new Map(staffList.map((s) => [s.id, s.name]));

  const assigned: { id: string; typeLabel: string; studentName: string; ownerId: string; ownerName: string }[] = [];
  for (const row of poolRows) {
    const type = taskTypeFromLabel(row.type as string);
    if (!type) continue;
    const studentId = (row.student_notion_ids as string[] | null)?.[0] ?? null;
    // 근무 여부는 "지금" 기준 — 과거 마감시각으로 판단하면 이미 퇴근한 사람을 고르게 된다.
    const route = routeTask(
      { type, studentId, date: today, time: now, classIds: ((row.class_notion_ids as string[] | null) ?? []).filter(Boolean) },
      { staff: candidates, classes: classInfos }
    );
    if (!route.assigned) continue;
    const id = (row.notion_id as string | null) ?? (row.id as string);
    // 선행 업무가 안 끝난 업무는 아직 사람에게 보내지 않는다.
    if ((await pendingDependencies(row)).length > 0) continue;
    const fresh = await pgGetByNotionId("TODO", id);
    if (!fresh) continue;
    // 가져가기와 같은 원자적 조건 — 그 사이 누가 가져갔으면(바뀐 행 0) 건너뛴다.
    const changed = await pgPatchWhere("TODO", id, UNASSIGNED_OPEN_FILTER, {
      staff_notion_ids: [route.staffId],
      staff_id: await pgResolveRelationId("STAFF", route.staffId),
      source_payload: mergeWorkflow(fresh, { assignedVia: "pool_auto", assignedAt: new Date().toISOString(), assignReason: route.reason }),
    });
    if (changed === 0) continue;
    const c = candidates.find((c) => c.id === route.staffId);
    if (c) c.openTaskCount += 1;
    if (row.notion_id) {
      const notionId = row.notion_id as string;
      fireAndForget("notion:autoAssignPoolTasks", () =>
        notion.pages.update({ page_id: notionId, properties: { 담당자: { relation: [{ id: route.staffId }] } } as any })
      );
    }
    assigned.push({
      id,
      typeLabel: row.type as string,
      studentName: studentId ? names.get(studentId) ?? "" : "",
      ownerId: route.staffId,
      ownerName: staffName.get(route.staffId) ?? "",
    });
  }
  return assigned;
}

// 원장 "지시업무 진행현황" — 미완료 전체 + 최근 7일 안에 갱신(완료 포함)된 업무.
export async function listTaskBoard(): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListTaskBoard(since, names, staffMap, classMap) as unknown as TaskRecord[];
  }
  return listAllOpenTasks();
}

export async function hasPriorFailure(studentId: string | null, typeLabel: string, excludeTaskId: string): Promise<boolean> {
  if (!studentId) return false;
  if (getDbProvider() === "postgres") {
    return pgHasPriorFailure(studentId, typeLabel, excludeTaskId);
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "관련학생", relation: { contains: studentId } },
        { property: "유형", select: { equals: typeLabel } },
        { property: "완료여부", checkbox: { equals: true } },
      ],
    },
  });
  return (records as any[]).some((p) => p.id !== excludeTaskId && isReviewOutcome(getRichText(p, "결과값")));
}

export async function completeTaskEntry(
  taskId: string,
  input: { outcome: string; memo?: string; urgent?: boolean; completedBy?: string }
): Promise<void> {
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("TODO", taskId);
    const patch: Record<string, unknown> = {
      complete: true,
      outcome: input.outcome,
      source_payload: mergeWorkflow(row, {
        completedAt: new Date().toISOString(),
        ...(input.completedBy ? { completedBy: input.completedBy } : {}),
      }),
    };
    if (input.memo !== undefined) patch.memo = input.memo;
    if (input.urgent !== undefined) patch.urgent = input.urgent;
    await pgPatchByNotionId("TODO", taskId, patch);
    fireAndForget("notion:completeTaskEntry", () =>
      notion.pages.update({
        page_id: taskId,
        properties: {
          완료여부: { checkbox: true },
          결과값: { rich_text: [{ text: { content: input.outcome } }] },
          ...(input.memo !== undefined ? { 메모: { rich_text: chunkRichText(input.memo) } } : {}),
          ...(input.urgent !== undefined ? { 긴급여부: { checkbox: input.urgent } } : {}),
        } as any,
      })
    );
    return;
  }
  const updated = await notion.pages.update({
    page_id: taskId,
    properties: {
      완료여부: { checkbox: true },
      결과값: { rich_text: [{ text: { content: input.outcome } }] },
      ...(input.memo !== undefined ? { 메모: { rich_text: chunkRichText(input.memo) } } : {}),
      ...(input.urgent !== undefined ? { 긴급여부: { checkbox: input.urgent } } : {}),
    } as any,
  });
  await dualWriteEntity("TODO", updated);
}

export async function acknowledgeTask(taskId: string): Promise<void> {
  if (getDbProvider() === "postgres") {
    await pgPatchByNotionId("TODO", taskId, { director_ack: true });
    fireAndForget("notion:acknowledgeTask", () =>
      notion.pages.update({ page_id: taskId, properties: { 원장확인: { checkbox: true } } as any })
    );
    return;
  }
  const updated = await notion.pages.update({ page_id: taskId, properties: { 원장확인: { checkbox: true } } as any });
  await dualWriteEntity("TODO", updated);
}

export async function getTask(taskId: string): Promise<TaskRecord | null> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return (await pgGetTask(taskId, names, staffMap, classMap)) as unknown as TaskRecord | null;
  }
  const page: any = await notion.pages.retrieve({ page_id: taskId }).catch(() => null);
  if (!page) return null;
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return mapTaskPage(page, names, staffMap, classMap);
}

// 지시→처리→결과→재지시 히스토리(섹션13) — 같은 줄기의 업무를 상위업무
// relation으로 따라간다.
export async function getTaskThread(taskId: string): Promise<TaskRecord[]> {
  const root = await getTask(taskId);
  if (!root) return [];
  if (getDbProvider() === "postgres") {
    const rootPgId = await pgResolveRelationId("TODO", taskId);
    if (!rootPgId) return [root];
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    const children = await pgGetTaskChildren(rootPgId, names, staffMap, classMap);
    return [root, ...(children as unknown as TaskRecord[])];
  }
  const children = await queryAllPages({
    data_source_id: DB.TODO,
    filter: { property: "상위업무", relation: { contains: taskId } },
  });
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return [root, ...(children as any[]).map((p) => mapTaskPage(p, names, staffMap, classMap))];
}

// 원장 확인함(섹션11/12): 완료됐지만 원장이 아직 확인 안 한 업무 중
// REVIEW/URGENT로 분류되는 것만 돌려준다 — NORMAL 완료는 원장 화면에 아예
// 올라가지 않는다(알림 폭탄 방지, 섹션15와 동일한 원칙).
export async function listReviewInbox(): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListReviewInbox(names, staffMap, classMap) as unknown as TaskRecord[];
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "완료여부", checkbox: { equals: true } },
        { property: "원장확인", checkbox: { equals: false } },
        { or: taskTypeOrFilter() },
      ],
    },
  });
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return (records as any[])
    .map((p) => mapTaskPage(p, names, staffMap, classMap))
    .filter((t) => classifyFeedback({ outcome: t.outcome, urgentFlag: t.urgent }) !== "NORMAL");
}

// "완료" 탭(섹션7) — 오늘 내가 처리한 업무만 보여준다(전체 이력이 아님).
export async function listCompletedToday(staffId: string, date: string): Promise<TaskRecord[]> {
  if (getDbProvider() === "postgres") {
    const [names, staffMap, classMap] = await Promise.all([pgStudentNameMap(), pgStaffNameMap(), classNamePgMap()]);
    return pgListCompletedToday(staffId, date, names, staffMap, classMap) as unknown as TaskRecord[];
  }
  const records = await queryAllPages({
    data_source_id: DB.TODO,
    filter: {
      and: [
        { property: "담당자", relation: { contains: staffId } },
        { property: "완료여부", checkbox: { equals: true } },
        { property: "예정일", date: { equals: date } },
        { or: taskTypeOrFilter() },
      ],
    },
  });
  const [names, staffMap, classMap] = await Promise.all([studentNameMap(), staffNameMap(), classNameMap()]);
  return (records as any[]).map((p) => mapTaskPage(p, names, staffMap, classMap));
}

// 기본업무(섹션9): 새 레코드를 대량 생성하지 않고, 오늘/지연된 미완료 업무를
// 유형별로 집계해 "재시험 대상 4명" 같은 동적 체크리스트를 만든다.
// tasks를 미리 조회해뒀으면(예: /director/tasks 페이지가 이미 listMyTasks를
// 부르는 경우) 넘겨서 Notion을 또 조회하지 않게 한다 — 안 넘기면 직접
// 조회한다(단독으로 쓰는 GET /api/tasks?scope=checklist 등).
export async function getBasicChecklist(staffId: string, date: string, tasks?: TaskRecord[]): Promise<{ label: string; count: number }[]> {
  const mine = tasks ?? (await listMyTasks(staffId));
  const due = mine.filter((t) => !t.date || t.date <= date);
  const countOf = (types: TaskType[]) => due.filter((t) => t.type && types.includes(t.type)).length;
  return [
    { label: "재시험 대상", count: countOf(["RETEST", "VOCAB_RETEST"]) },
    { label: "미처리 암기 확인", count: countOf(["MEMORIZATION_CHECK"]) },
    { label: "숙제 미완료 확인", count: countOf(["HOMEWORK_CHECK"]) },
    { label: "출력/전달 대기", count: countOf(["PRINT", "DELIVERY"]) },
    { label: "보충지도 준비", count: countOf(["SUPPLEMENT_TEACHING"]) },
  ].filter((c) => c.count > 0);
}

// ---------------------------------------------------------------------------
// 화면녹화 AI 매뉴얼(섹션16~24) — DB.MANUAL/DB.MANUAL_STEP은 app/api/admin/setup
// 으로 한 번 생성하기 전까지 비어있을 수 있어(lib/notion.ts 상단 DB 참고),
// 모든 함수가 사용 전에 먼저 확인한다. 영상/스크린샷 실제 바이너리는 Notion이
// 아니라 Vercel Blob에 저장하고, 여기는 그 URL과 메타데이터만 갖는다.
// ---------------------------------------------------------------------------

function requireManualDb(): string {
  if (!DB.MANUAL) throw new Error("NOTION_DB_MANUAL이 설정되지 않았습니다. 먼저 /api/admin/setup을 실행하세요.");
  return DB.MANUAL;
}
function requireManualStepDb(): string {
  if (!DB.MANUAL_STEP) throw new Error("NOTION_DB_MANUAL_STEP이 설정되지 않았습니다. 먼저 /api/admin/setup을 실행하세요.");
  return DB.MANUAL_STEP;
}

export type ManualStatus = "DRAFT" | "REVIEW" | "PUBLISHED";

export type ManualRecord = {
  id: string;
  title: string;
  category: string;
  targetRoles: string[];
  status: ManualStatus;
  sourceVideoUrl: string | null;
  summary: string;
  createdBy: string;
  createdAt: string | null;
};

function mapManualPage(p: any): ManualRecord {
  return {
    id: p.id,
    title: getTitle(p, "제목"),
    category: getSelect(p, "카테고리") ?? "",
    targetRoles: getMultiSelect(p, "대상역할"),
    status: (getSelect(p, "상태") as ManualStatus) ?? "DRAFT",
    sourceVideoUrl: getUrl(p, "원본영상"),
    summary: getRichText(p, "요약"),
    createdBy: getRichText(p, "작성자"),
    createdAt: p.created_time ?? null,
  };
}

function notionCreateManualDraft(input: { title: string; category: string; targetRoles: string[]; sourceVideoUrl: string; summary: string; createdBy: string }) {
  return notion.pages.create({
    parent: { data_source_id: requireManualDb() } as any,
    properties: {
      제목: { title: [{ text: { content: input.title } }] },
      카테고리: { select: { name: input.category || "기타" } },
      대상역할: { multi_select: input.targetRoles.map((r) => ({ name: r })) },
      상태: { select: { name: "DRAFT" } },
      원본영상: { url: input.sourceVideoUrl },
      요약: { rich_text: chunkRichText(input.summary) },
      작성자: { rich_text: [{ text: { content: input.createdBy } }] },
    } as any,
  });
}

function mapPgManualRow(row: Record<string, unknown>): ManualRecord {
  return {
    id: (row.notion_id as string | null) ?? (row.id as string),
    title: (row.title as string) ?? "",
    category: (row.category as string) ?? "",
    targetRoles: (row.target_roles as string[]) ?? [],
    status: ((row.status as ManualStatus | null) ?? "DRAFT") as ManualStatus,
    sourceVideoUrl: (row.video_url as string | null) ?? null,
    summary: (row.summary as string) ?? "",
    createdBy: (row.author as string) ?? "",
    createdAt: ((row.source_payload as any)?.notion_created_time as string | undefined) ?? (row.created_at as string | null) ?? null,
  };
}

// `supabase/schema/004_manual_steps_title.sql` 적용 완료(원장, 2026-09-19,
// staff.md PART 16) — 이제 postgres-primary로 전환 가능. manualId(dual-id)
// 를 pgResolveRelationId로 처리하므로, createManualDraft가 postgres에
// 먼저 쓰고 Notion을 나중에(best-effort) 미러해도 createManualSteps가
// 바로 이어서 부르는 데 문제없다(예전 주석이 걱정했던 "Notion id가 아직
// 없어 스텝을 못 만드는" 문제는 dual-id 규약으로 이미 해결돼 있었음).
export async function createManualDraft(input: {
  title: string;
  category: string;
  targetRoles: string[];
  sourceVideoUrl: string;
  summary: string;
  createdBy: string;
}): Promise<string> {
  if (getDbProvider() === "postgres") {
    const row = await pgInsertRow("MANUAL", {
      title: input.title,
      category: input.category || "기타",
      target_roles: input.targetRoles,
      status: "DRAFT",
      video_url: input.sourceVideoUrl,
      summary: input.summary,
      author: input.createdBy,
    });
    fireAndForget("notion:createManualDraft", async () => {
      const page = await notionCreateManualDraft(input);
      await pgSetNotionId("MANUAL", row.id, page.id);
    });
    return row.id;
  }
  const page = await notionCreateManualDraft(input);
  await dualWriteEntity("MANUAL", page);
  return page.id;
}

export async function listManuals(opts: { status?: ManualStatus; role?: string } = {}): Promise<ManualRecord[]> {
  // 매뉴얼 기능 자체가 아직 설정 안 됐는지(원장이 /api/admin/setup을 아직
  // 안 돌림)는 provider와 무관하게 항상 같은 방식으로 확인한다 — Postgres
  // 경로라고 이 경우에 조용히 빈 배열을 돌려주면(manuals 테이블 자체는
  // 항상 존재하니) "기능 미설정" 안내가 사라지고 "매뉴얼이 없다"로
  // 보여서 혼동을 준다.
  requireManualDb();
  if (getDbProvider() === "postgres") {
    let manuals = (await pgListManuals({ status: opts.status })) as unknown as ManualRecord[];
    if (opts.role) manuals = manuals.filter((m) => m.targetRoles.length === 0 || m.targetRoles.includes(opts.role as string));
    return manuals;
  }
  const filters: any[] = [];
  if (opts.status) filters.push({ property: "상태", select: { equals: opts.status } });
  const records = await queryAllPages({
    data_source_id: requireManualDb(),
    filter: filters.length > 0 ? { and: filters } : undefined,
  });
  let manuals = (records as any[]).map(mapManualPage);
  if (opts.role) manuals = manuals.filter((m) => m.targetRoles.length === 0 || m.targetRoles.includes(opts.role as string));
  return manuals;
}

export async function getManual(id: string): Promise<ManualRecord | null> {
  if (getDbProvider() === "postgres") {
    const row = await pgGetByNotionId("MANUAL", id);
    return row ? mapPgManualRow(row) : null;
  }
  const page: any = await notion.pages.retrieve({ page_id: id }).catch(() => null);
  return page ? mapManualPage(page) : null;
}

export async function updateManual(
  id: string,
  input: { title?: string; category?: string; targetRoles?: string[]; status?: ManualStatus; summary?: string }
): Promise<void> {
  function buildProperties() {
    const properties: any = {};
    if (input.title !== undefined) properties["제목"] = { title: [{ text: { content: input.title } }] };
    if (input.category !== undefined) properties["카테고리"] = { select: { name: input.category || "기타" } };
    if (input.targetRoles !== undefined) properties["대상역할"] = { multi_select: input.targetRoles.map((r) => ({ name: r })) };
    if (input.status !== undefined) properties["상태"] = { select: { name: input.status } };
    if (input.summary !== undefined) properties["요약"] = { rich_text: chunkRichText(input.summary) };
    return properties;
  }
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.category !== undefined) patch.category = input.category || "기타";
    if (input.targetRoles !== undefined) patch.target_roles = input.targetRoles;
    if (input.status !== undefined) patch.status = input.status;
    if (input.summary !== undefined) patch.summary = input.summary;
    await pgPatchByNotionId("MANUAL", id, patch);
    fireAndForget("notion:updateManual", () => notion.pages.update({ page_id: id, properties: buildProperties() }));
    return;
  }
  const updated = await notion.pages.update({ page_id: id, properties: buildProperties() });
  await dualWriteEntity("MANUAL", updated);
}

export type ManualStepRecord = {
  id: string;
  manualId: string;
  order: number;
  title: string;
  description: string;
  screenshot: string | null;
  videoTimestamp: string;
  warning: string;
  relatedPath: string;
  keywords: string;
};

function mapManualStepPage(p: any): ManualStepRecord {
  return {
    id: p.id,
    manualId: getRelationIds(p, "매뉴얼")[0] ?? "",
    order: getNumber(p, "순서") ?? 0,
    title: getTitle(p, "제목"),
    description: getRichText(p, "설명"),
    screenshot: getUrl(p, "스크린샷"),
    videoTimestamp: getRichText(p, "영상타임스탬프"),
    warning: getRichText(p, "주의사항"),
    relatedPath: getRichText(p, "관련경로"),
    keywords: getRichText(p, "키워드"),
  };
}

function mapPgManualStepRow(row: Record<string, unknown>): ManualStepRecord {
  return {
    id: (row.notion_id as string | null) ?? (row.id as string),
    manualId: (row.manual_notion_ids as string[] | undefined)?.[0] ?? "",
    order: (row.step_order as number | null) ?? 0,
    title: (row.title as string) ?? "",
    description: (row.description as string) ?? "",
    screenshot: (row.screenshot_url as string | null) ?? null,
    videoTimestamp: (row.video_timestamp as string) ?? "",
    warning: (row.caution as string) ?? "",
    relatedPath: (row.related_path as string) ?? "",
    keywords: (row.keywords as string) ?? "",
  };
}

type NewManualStepInput = {
  order: number;
  title: string;
  description: string;
  screenshot: string;
  videoTimestamp: string;
  warning?: string;
  relatedPath?: string;
  keywords?: string;
};

function buildManualStepNotionProps(manualId: string, step: NewManualStepInput) {
  return {
    제목: { title: [{ text: { content: step.title } }] },
    매뉴얼: { relation: [{ id: manualId }] },
    순서: { number: step.order },
    설명: { rich_text: chunkRichText(step.description) },
    스크린샷: { url: step.screenshot },
    영상타임스탬프: { rich_text: [{ text: { content: step.videoTimestamp } }] },
    ...(step.warning ? { 주의사항: { rich_text: chunkRichText(step.warning) } } : {}),
    ...(step.relatedPath ? { 관련경로: { rich_text: [{ text: { content: step.relatedPath } }] } } : {}),
    ...(step.keywords ? { 키워드: { rich_text: [{ text: { content: step.keywords } }] } } : {}),
  };
}

export async function createManualSteps(manualId: string, steps: NewManualStepInput[]): Promise<void> {
  if (getDbProvider() === "postgres") {
    const manualPgId = await pgResolveRelationId("MANUAL", manualId);
    for (const step of steps) {
      const row = await pgInsertRow("MANUAL_STEP", {
        title: step.title,
        manual_id: manualPgId,
        manual_notion_ids: [manualId],
        step_order: step.order,
        description: step.description,
        screenshot_url: step.screenshot || null,
        video_timestamp: step.videoTimestamp,
        caution: step.warning ?? "",
        related_path: step.relatedPath ?? "",
        keywords: step.keywords ?? "",
      });
      fireAndForget("notion:createManualSteps", async () => {
        const created = await notion.pages.create({
          parent: { data_source_id: requireManualStepDb() } as any,
          properties: buildManualStepNotionProps(manualId, step) as any,
        });
        await pgSetNotionId("MANUAL_STEP", row.id, created.id);
      });
    }
    return;
  }
  const stepDb = requireManualStepDb();
  for (const step of steps) {
    const created = await notion.pages.create({
      parent: { data_source_id: stepDb } as any,
      properties: {
        제목: { title: [{ text: { content: step.title } }] },
        매뉴얼: { relation: [{ id: manualId }] },
        순서: { number: step.order },
        설명: { rich_text: chunkRichText(step.description) },
        스크린샷: { url: step.screenshot },
        영상타임스탬프: { rich_text: [{ text: { content: step.videoTimestamp } }] },
        ...(step.warning ? { 주의사항: { rich_text: chunkRichText(step.warning) } } : {}),
        ...(step.relatedPath ? { 관련경로: { rich_text: [{ text: { content: step.relatedPath } }] } } : {}),
        ...(step.keywords ? { 키워드: { rich_text: [{ text: { content: step.keywords } }] } } : {}),
      } as any,
    });
    await dualWriteEntity("MANUAL_STEP", created);
  }
}

export async function listManualSteps(manualId: string): Promise<ManualStepRecord[]> {
  if (getDbProvider() === "postgres") {
    const manualPgId = await pgResolveRelationId("MANUAL", manualId);
    if (!manualPgId) return [];
    const rows = await pgQueryRaw("MANUAL_STEP", `manual_id=eq.${manualPgId}`);
    return rows
      .filter(pgNotArchived)
      .map(mapPgManualStepRow)
      .sort((a, b) => a.order - b.order);
  }
  const records = await queryAllPages({
    data_source_id: requireManualStepDb(),
    filter: { property: "매뉴얼", relation: { contains: manualId } },
  });
  return (records as any[]).map(mapManualStepPage).sort((a, b) => a.order - b.order);
}

export async function updateManualStep(
  id: string,
  input: { title?: string; description?: string; screenshot?: string | null; warning?: string; relatedPath?: string; order?: number }
): Promise<void> {
  const buildProperties = () => {
    const properties: any = {};
    if (input.title !== undefined) properties["제목"] = { title: [{ text: { content: input.title } }] };
    if (input.description !== undefined) properties["설명"] = { rich_text: chunkRichText(input.description) };
    if (input.screenshot !== undefined) properties["스크린샷"] = { url: input.screenshot };
    if (input.warning !== undefined) properties["주의사항"] = { rich_text: chunkRichText(input.warning) };
    if (input.relatedPath !== undefined) properties["관련경로"] = { rich_text: [{ text: { content: input.relatedPath } }] };
    if (input.order !== undefined) properties["순서"] = { number: input.order };
    return properties;
  };
  if (getDbProvider() === "postgres") {
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description;
    if (input.screenshot !== undefined) patch.screenshot_url = input.screenshot;
    if (input.warning !== undefined) patch.caution = input.warning;
    if (input.relatedPath !== undefined) patch.related_path = input.relatedPath;
    if (input.order !== undefined) patch.step_order = input.order;
    await pgPatchByNotionId("MANUAL_STEP", id, patch);
    fireAndForget("notion:updateManualStep", () => notion.pages.update({ page_id: id, properties: buildProperties() }));
    return;
  }
  const updated = await notion.pages.update({ page_id: id, properties: buildProperties() });
  await dualWriteEntity("MANUAL_STEP", updated);
}

export async function deleteManualStep(id: string): Promise<void> {
  if (getDbProvider() === "postgres") {
    await pgArchiveByNotionId("MANUAL_STEP", id);
    fireAndForget("notion:deleteManualStep", () => notion.pages.update({ page_id: id, archived: true }));
    return;
  }
  const archived = await notion.pages.update({ page_id: id, archived: true });
  await dualWriteEntity("MANUAL_STEP", archived);
}

// 화면 연결(섹션23) — "? 사용방법" 링크가 현재 경로와 관련경로가 일치하는
// 게시된 스텝을 찾을 때 쓴다. DB.MANUAL_STEP이 아직 없으면 조용히 빈 배열
// — 이 가드는 provider와 무관하다(listManuals의 requireManualDb()와 같은
// 이유: 매뉴얼 기능 자체가 /api/admin/setup으로 아직 설정 안 된 상태를
// 가리키는 판단 기준으로 원래부터 Notion env var를 써왔다).
export async function listPublishedStepsByPath(path: string): Promise<ManualStepRecord[]> {
  if (!DB.MANUAL_STEP || !DB.MANUAL) return [];
  if (getDbProvider() === "postgres") {
    const rows = (await pgQueryRaw("MANUAL_STEP", `related_path=eq.${encodeURIComponent(path)}`)).filter(pgNotArchived);
    if (rows.length === 0) return [];
    const manualIds = Array.from(
      new Set(rows.map((r) => (r.manual_notion_ids as string[] | undefined)?.[0]).filter((v): v is string => !!v))
    );
    const publishedManualIds = new Set<string>();
    for (const id of manualIds) {
      const m = await getManual(id);
      if (m?.status === "PUBLISHED") publishedManualIds.add(id);
    }
    return rows
      .map(mapPgManualStepRow)
      .filter((s) => publishedManualIds.has(s.manualId))
      .sort((a, b) => a.order - b.order);
  }
  const steps = await queryAllPages({
    data_source_id: DB.MANUAL_STEP,
    filter: { property: "관련경로", rich_text: { equals: path } },
  });
  if (steps.length === 0) return [];
  const manualIds = new Set((steps as any[]).map((s) => getRelationIds(s, "매뉴얼")[0]).filter(Boolean));
  const publishedManualIds = new Set<string>();
  for (const id of manualIds) {
    const m = await getManual(id as string);
    if (m?.status === "PUBLISHED") publishedManualIds.add(id as string);
  }
  return (steps as any[])
    .map(mapManualStepPage)
    .filter((s) => publishedManualIds.has(s.manualId))
    .sort((a, b) => a.order - b.order);
}

// 행정용 "오늘 브리핑 보내기" + 미기록 교시 Slack 안내 — 그 날짜에 수업이 있는 반마다
// 교시별 기록여부(반 관리의 요일별 교시 담당교사 기준)와 학생별 통합 브리핑을 만든다.
export type DailyBriefingClass = {
  classId: string;
  className: string;
  level: string;
  periods: PeriodStatus[];
  complete: boolean;
  briefings: { studentId: string; studentName: string; text: string }[];
};

export async function getDailyBriefingBundle(date: string): Promise<DailyBriefingClass[]> {
  if (getDbProvider() !== "postgres") return [];
  const KOREAN_WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
  const weekday = KOREAN_WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const [classes, progressRows, dailyRows, studentNames] = await Promise.all([
    listClasses(),
    pgQueryRaw("CLASS_PROGRESS", `record_date=eq.${date}`),
    pgQueryRaw("DAILY_RECORD", `record_date=eq.${date}`),
    pgStudentNameMap(),
  ]);
  const dailyByProgress = new Map<string, Record<string, unknown>[]>();
  for (const d of dailyRows.filter(pgNotArchived)) {
    for (const pid of (d.class_progress_notion_ids as string[] | null) ?? []) {
      dailyByProgress.set(pid, [...(dailyByProgress.get(pid) ?? []), d]);
    }
  }
  const recordsByClass = new Map<string, BriefingPeriodRecord[]>();
  for (const r of progressRows.filter(pgNotArchived)) {
    const daily = [...(dailyByProgress.get(r.id as string) ?? []), ...(r.notion_id ? dailyByProgress.get(r.notion_id as string) ?? [] : [])];
    if (daily.length === 0) continue; // 진도만 먼저 들어간(학생 기록 없는) 행은 아직 미기록
    const students: Record<string, BriefingStudentFlags> = {};
    for (const dp of daily) {
      const sid = (dp.student_notion_ids as string[] | null)?.[0];
      if (!sid) continue;
      students[sid] = {
        absent: dp.attendance === "결석",
        vocabFail: dp.vocab_result === "재시험",
        homeworkIncomplete: !dp.homework_done,
        individualNotice: (dp.note as string) ?? "",
        scores: parseAchievementScores((dp.achievement as string) ?? "").map((s) => ({ type: s.type, raw: achievementScoreToRaw(s) })),
      };
    }
    const rec: BriefingPeriodRecord = {
      period: (r.period as string | null) ?? "",
      subjects: (r.subjects as string[] | null) ?? [],
      progress: (r.progress_content as string) ?? "",
      homework: (r.homework_content as string) ?? "",
      nextAssignment: (r.next_test as string) ?? "",
      notice: (r.notice as string) ?? "",
      students,
    };
    for (const cid of (r.class_notion_ids as string[] | null) ?? []) recordsByClass.set(cid, [...(recordsByClass.get(cid) ?? []), rec]);
  }

  const out: DailyBriefingClass[] = [];
  for (const c of classes) {
    const records = recordsByClass.get(c.id) ?? [];
    const scheduled = c.type !== "시험대비" && c.days.includes(weekday);
    if (!scheduled && records.length === 0) continue;
    const periods = periodStatuses({
      dayTeachers: c.dayTeachers?.[weekday],
      classTeachers: c.teachers ?? [],
      recordedPeriods: records.map((r) => r.period),
    });
    out.push({
      classId: c.id,
      className: c.name,
      level: (c.level as string | null) ?? "",
      periods,
      complete: periods.every((p) => p.recorded),
      briefings: buildClassBriefings({ date, className: c.name, records, studentNames }),
    });
  }
  return out.sort((a, b) => Number(a.complete) - Number(b.complete) || a.className.localeCompare(b.className, "ko"));
}
