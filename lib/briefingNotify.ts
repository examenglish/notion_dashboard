// 미기록 교시 Slack 안내 — 선생님이 메시지의 링크를 누르면 그 반·날짜·교시가 골라진
// 수업기록 화면이 바로 열린다. 채널: SLACK_BRIEFING_CHANNEL_ID(없으면 SLACK_TASK_CHANNEL_ID).
import { getDailyBriefingBundle, type DailyBriefingClass } from "./notion";
import { postSlackMessage } from "./slack";
import { schoolLevelOf } from "./briefingMerge";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

export function recordInputUrl(base: string, classId: string, date: string, period: string): string {
  const q = new URLSearchParams({ tab: "records", classId, date });
  if (period) q.set("period", period);
  return `${base}/director/input?${q.toString()}`;
}

export function formatGapSlackMessage(date: string, classes: DailyBriefingClass[], base: string): string | null {
  const gaps = classes.flatMap((c) => c.periods.filter((p) => !p.recorded).map((p) => ({ c, p })));
  if (gaps.length === 0) return null;
  const [, m, d] = date.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const lines = [`📋 *${m}/${d}(${weekday}) 수업기록 미입력 ${gaps.length}건* — 링크를 누르면 그 반·교시 입력 화면이 열립니다.`];
  for (const { c, p } of gaps) {
    const who = p.teacher ? ` — ${p.teacher} 선생님` : "";
    lines.push(`• ${c.className}${p.period ? ` ${p.period}` : ""}${who}  <${recordInputUrl(base, c.classId, date, p.period)}|입력하기>`);
  }
  lines.push(`\n모두 입력되면 행정에서 <${base}/director/briefings?date=${date}|오늘 브리핑 보내기>로 학생별 통합 브리핑을 보냅니다.`);
  return lines.join("\n");
}

// SLACK_BRIEFING_CHANNELS="초등=#채널,중등=#채널,고등=#채널" — 학교급별 채널(채널 ID 또는 #이름).
// 없으면 SLACK_BRIEFING_CHANNEL_ID 한 곳으로. 학교급을 모르는 반은 SLACK_BRIEFING_CHANNEL_ID,
// 그것도 없으면 학교급 채널 모두에 보낸다(안내가 빠지지 않게).
export function routeGapsToChannels(classes: DailyBriefingClass[]): Map<string, DailyBriefingClass[]> {
  const byLevel = new Map<string, string>();
  for (const part of (process.env.SLACK_BRIEFING_CHANNELS ?? "").split(",")) {
    const [k, v] = part.split("=").map((x) => x?.trim());
    if (k && v) byLevel.set(k, v);
  }
  const fallback = process.env.SLACK_BRIEFING_CHANNEL_ID || undefined;
  const out = new Map<string, DailyBriefingClass[]>();
  const add = (ch: string, c: DailyBriefingClass) => out.set(ch, [...(out.get(ch) ?? []), c]);
  for (const c of classes) {
    if (c.complete) continue;
    const lv = schoolLevelOf(c.className, c.level);
    const ch = lv ? byLevel.get(lv) ?? fallback : fallback;
    if (ch) add(ch, c);
    else if (!lv) for (const v of new Set(byLevel.values())) add(v, c);
  }
  return out;
}

// only: 화면에서 고른 반·교시만 보낼 때 ["classId|1교시", ...] (없으면 미입력 전부)
export async function sendBriefingGapNotice(
  date: string,
  base: string,
  only?: string[]
): Promise<{ sent: boolean; gapCount: number; channels?: number; reason?: string }> {
  const pick = only ? new Set(only) : null;
  const classes = (await getDailyBriefingBundle(date))
    .map((c) => (pick ? { ...c, periods: c.periods.map((p) => (pick.has(`${c.classId}|${p.period}`) ? p : { ...p, recorded: true })) } : c))
    .map((c) => ({ ...c, complete: c.periods.every((p) => p.recorded) }));
  const gapCount = classes.reduce((n, c) => n + c.periods.filter((p) => !p.recorded).length, 0);
  if (gapCount === 0) return { sent: false, gapCount: 0, reason: "미입력 없음" };
  const routes = routeGapsToChannels(classes);
  if (routes.size === 0) return { sent: false, gapCount, reason: "Slack 채널 미설정" };
  const failed: string[] = [];
  for (const [channel, list] of routes) {
    const text = formatGapSlackMessage(date, list, base);
    if (text && !(await postSlackMessage(channel, text))) failed.push(channel);
  }
  if (failed.length > 0) {
    return { sent: failed.length < routes.size, gapCount, channels: routes.size - failed.length, reason: `Slack 발송 실패(${failed.join(", ")}) — 봇 권한(chat:write)과 채널 초대를 확인해 주세요` };
  }
  return { sent: true, gapCount, channels: routes.size };
}

export function appBaseUrl(requestOrigin: string): string {
  return (process.env.APP_PUBLIC_URL || requestOrigin).replace(/\/$/, "");
}
