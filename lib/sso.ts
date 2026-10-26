// 통합 로그인(academy-sso) — 금정·사직(이후 지점·타학원 포함) 배포마다 IdP 클라이언트가 따로 있고,
// IdP가 "이 지점 직원 + 이 앱 계정 연결"을 확인한 뒤 app_user_id(= staff id)를 내려준다.
// 여기서는 그 staff가 이 배포 지점(ACADEMY_BRANCH_ID)의 재직자인지 한 번 더 확인하고
// 기존과 같은 HMAC 세션 쿠키를 만든다. SSO_* 환경변수가 없으면 통합 로그인은 꺼진다(기존 PIN 로그인만).
import { endStaffSessions, findStaffIdBySsoSubject, getStaffInBranch, recordStaffSsoSubject } from "./notion";
import type { SessionData } from "./session";
import { ssoConfigFromEnv, type SsoConfig, type SsoIdentity } from "./ssoClient";

export const SSO_PENDING_COOKIE = "academy_sso_pending";

export function ssoConfig(origin?: string): SsoConfig | null {
  return ssoConfigFromEnv(
    { ...process.env, SSO_POST_LOGOUT_REDIRECT_URI: process.env.SSO_POST_LOGOUT_REDIRECT_URI ?? (process.env.SSO_APP_ORIGIN ?? origin ?? "") + "/login" },
    origin,
  );
}

export function branchCode(): string | undefined {
  return process.env.ACADEMY_BRANCH_ID ?? process.env.MIGRATION_BRANCH_CODE;
}

export type SsoLoginResult = { ok: true; session: SessionData } | { ok: false; message: string };

export async function sessionFromIdentity(identity: SsoIdentity, now = Date.now()): Promise<SsoLoginResult> {
  const branch = branchCode();
  if (!branch || !identity.branches.some((b) => b.code === branch)) {
    return { ok: false, message: "이 지점에 등록된 통합 계정이 아닙니다." };
  }
  const staff = await getStaffInBranch(identity.appUserId);
  if (!staff || !staff.active) {
    return { ok: false, message: "연결된 직원 계정을 이 지점에서 찾을 수 없거나 비활성 상태입니다. 원장님께 문의해 주세요." };
  }
  await recordStaffSsoSubject(staff.id, identity.sub);
  return { ok: true, session: { staffId: staff.id, name: staff.name, role: staff.role, issuedAt: now, sso: true } };
}

/** IdP back-channel logout: 그 사람의 이 지점 세션을 모두 끊는다. 이 지점 직원이 아니면 할 일이 없다. */
export async function endSessionsForSubject(subject: string): Promise<boolean> {
  const staffId = await findStaffIdBySsoSubject(subject);
  if (!staffId) return false;
  await endStaffSessions(staffId);
  return true;
}
