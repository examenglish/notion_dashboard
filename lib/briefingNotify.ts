// 미기록 교시 Slack 안내 — 선생님이 메시지의 링크를 누르면 그 반·날짜·교시가 골라진
// 수업기록 화면이 바로 열린다. 채널: SLACK_BRIEFING_CHANNEL_ID(없으면 SLACK_TASK_CHANNEL_ID).
import { getDailyBriefingBundle, type DailyBriefingClass } from "./notion";
import { postSlackMessage } from "./slack";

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

export function briefingChannel(): string | undefined {
  return process.env.SLACK_BRIEFING_CHANNEL_ID || process.env.SLACK_TASK_CHANNEL_ID || undefined;
}

export async function sendBriefingGapNotice(date: string, base: string): Promise<{ sent: boolean; gapCount: number; reason?: string }> {
  const channel = briefingChannel();
  const classes = await getDailyBriefingBundle(date);
  const text = formatGapSlackMessage(date, classes, base);
  const gapCount = classes.reduce((n, c) => n + c.periods.filter((p) => !p.recorded).length, 0);
  if (!text) return { sent: false, gapCount: 0, reason: "미입력 없음" };
  if (!channel) return { sent: false, gapCount, reason: "Slack 채널 미설정" };
  await postSlackMessage(channel, text);
  return { sent: true, gapCount };
}

export function appBaseUrl(requestOrigin: string): string {
  return (process.env.APP_PUBLIC_URL || requestOrigin).replace(/\/$/, "");
}
