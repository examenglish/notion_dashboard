// 통합 로그인(academy-sso) — 콜백 이후 판단과 back-channel logout 처리.
// id_token 서명·state·PKCE·logout_token 검증(lib/ssoClient.ts)은 academy-sso 저장소 E2E가 실제 IdP로 확인한다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SsoIdentity } from "./ssoClient";

const staffRows = vi.hoisted(() => new Map<string, { id: string; name: string; role: string | null; active: boolean }>());
const calls = vi.hoisted(() => ({ recorded: [] as [string, string][], ended: [] as string[], subjects: new Map<string, string>() }));

vi.mock("./notion", () => ({
  getStaffInBranch: vi.fn(async (id: string) => staffRows.get(id) ?? null),
  recordStaffSsoSubject: vi.fn(async (staffId: string, sub: string) => {
    calls.recorded.push([staffId, sub]);
    calls.subjects.set(sub, staffId);
  }),
  findStaffIdBySsoSubject: vi.fn(async (sub: string) => calls.subjects.get(sub) ?? null),
  endStaffSessions: vi.fn(async (staffId: string) => {
    calls.ended.push(staffId);
  }),
}));

const { endSessionsForSubject, sessionFromIdentity, ssoConfig } = await import("./sso");

const SUB = "6f1c2f0e-1111-4c4c-9c9c-000000000001";
function identity(overrides: Partial<SsoIdentity> = {}): SsoIdentity {
  return {
    sub: SUB,
    name: "김선생",
    loginId: "kim",
    academy: { id: "a", code: "examenglish", name: "이그잼영어" },
    branches: [{ code: "geumjeong", name: "금정", roles: ["teacher"] }],
    appUserId: "notion-kim",
    idToken: "x.y.z",
    ...overrides,
  };
}

describe("academy-sso 통합 로그인", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    staffRows.clear();
    calls.recorded.length = 0;
    calls.ended.length = 0;
    calls.subjects.clear();
    process.env.ACADEMY_BRANCH_ID = "geumjeong";
    staffRows.set("notion-kim", { id: "notion-kim", name: "김선생", role: "강사", active: true });
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("이 지점 재직자면 기존 형식의 세션을 만들고 IdP sub를 기록한다", async () => {
    const result = await sessionFromIdentity(identity(), 1000);
    expect(result).toEqual({ ok: true, session: { staffId: "notion-kim", name: "김선생", role: "강사", issuedAt: 1000, sso: true } });
    expect(calls.recorded).toEqual([["notion-kim", SUB]]);
  });

  it("다른 지점 통합 계정은 직원 조회 전에 거부한다(사직 계정 → 금정 배포)", async () => {
    const result = await sessionFromIdentity(identity({ branches: [{ code: "sajik", name: "사직", roles: ["assistant"] }] }));
    expect(result.ok).toBe(false);
    expect(calls.recorded).toEqual([]);
  });

  it("배포에 지점 코드가 없으면 거부한다(fail closed)", async () => {
    delete process.env.ACADEMY_BRANCH_ID;
    delete process.env.MIGRATION_BRANCH_CODE;
    expect((await sessionFromIdentity(identity())).ok).toBe(false);
  });

  it("연결된 직원이 없거나 비활성(퇴사)이면 거부한다", async () => {
    expect((await sessionFromIdentity(identity({ appUserId: "other-branch-staff" }))).ok).toBe(false);
    staffRows.set("notion-kim", { id: "notion-kim", name: "김선생", role: "강사", active: false });
    expect((await sessionFromIdentity(identity())).ok).toBe(false);
  });

  it("back-channel logout은 기록된 sub의 직원 세션을 끊고, 모르는 sub은 무시한다", async () => {
    await sessionFromIdentity(identity());
    expect(await endSessionsForSubject(SUB)).toBe(true);
    expect(calls.ended).toEqual(["notion-kim"]);
    expect(await endSessionsForSubject("6f1c2f0e-1111-4c4c-9c9c-000000000999")).toBe(false);
    expect(calls.ended).toEqual(["notion-kim"]);
  });

  it("SSO_* 환경변수가 모두 있을 때만 켜진다", () => {
    delete process.env.SSO_ISSUER;
    expect(ssoConfig("https://staff.examenglishsj.co.kr")).toBeNull();
    process.env.SSO_ISSUER = "https://sso.examenglishsj.co.kr";
    process.env.SSO_CLIENT_ID = "webapp-geumjeong";
    process.env.SSO_CLIENT_SECRET = "s";
    expect(ssoConfig("https://staff.examenglishsj.co.kr")).toEqual({
      issuer: "https://sso.examenglishsj.co.kr",
      clientId: "webapp-geumjeong",
      clientSecret: "s",
      redirectUri: "https://staff.examenglishsj.co.kr/api/sso/callback",
      postLogoutRedirectUri: "https://staff.examenglishsj.co.kr/login",
    });
  });
});
