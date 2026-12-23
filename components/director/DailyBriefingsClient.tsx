"use client";

import { useCallback, useEffect, useState } from "react";
import type { DailyBriefingClass } from "@/lib/notion";

// 행정용 오늘 브리핑 보내기 — 반마다 교시 기록여부를 보고, 학생별 통합 브리핑을 복사해 보낸다.
export default function DailyBriefingsClient({ initialDate, canNotify }: { initialDate: string; canNotify: boolean }) {
  const [date, setDate] = useState(initialDate);
  const [classes, setClasses] = useState<DailyBriefingClass[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [notifyMsg, setNotifyMsg] = useState<string | null>(null);
  // 미입력 교시 중 Slack으로 보낼 것("classId|교시") — 반 체크로 그 반 미입력 전부, 교시 체크로 하나씩
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setClasses(null);
    setError(null);
    try {
      const res = await fetch(`/api/briefings/daily?date=${date}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "불러오지 못했습니다.");
      setClasses(data.classes);
      setSelected(new Set());
    } catch (e) {
      setError(e instanceof Error ? e.message : "불러오지 못했습니다.");
    }
  }, [date]);

  useEffect(() => {
    load();
  }, [load]);

  function copy(id: string, text: string) {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(id);
      setTimeout(() => setCopied(null), 1500);
    });
  }

  async function notify() {
    setNotifyMsg("보내는 중…");
    const res = await fetch(`/api/briefings/daily?date=${date}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ only: Array.from(selected) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return setNotifyMsg(data.error ?? "보내지 못했습니다.");
    setNotifyMsg(data.reason ? `${data.sent ? "일부만 보냄" : "보내지 못함"}: ${data.reason}` : `Slack 채널 ${data.channels}곳에 안내했습니다.`);
  }

  const gapCount = classes?.reduce((n, c) => n + c.periods.filter((p) => !p.recorded).length, 0) ?? 0;
  const allGapKeys = classes?.flatMap((c) => c.periods.filter((p) => !p.recorded).map((p) => `${c.classId}|${p.period}`)) ?? [];
  const toggle = (k: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const doneCount = classes?.filter((c) => c.complete).length ?? 0;

  return (
    <div className="card">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ maxWidth: 170 }} />
        <button type="button" className="secondary" onClick={load}>새로고침</button>
        {classes && (
          <span className="muted">
            반 {classes.length}개 중 {doneCount}개 완료{gapCount > 0 && ` · 미입력 교시 ${gapCount}건`}
          </span>
        )}
        {canNotify && gapCount > 0 && (
          <>
            <button type="button" className="secondary" onClick={notify} disabled={selected.size === 0}>
              고른 {selected.size}건 Slack 안내
            </button>
            <button type="button" className="secondary" onClick={() => setSelected(new Set(allGapKeys))}>전체 선택</button>
            <button type="button" className="secondary" onClick={() => setSelected(new Set())}>선택 해제</button>
          </>
        )}
      </div>
      {notifyMsg && <p className="muted" style={{ marginTop: 8 }}>{notifyMsg}</p>}
      {error && <p className="error">{error}</p>}
      {!classes && !error && <p className="muted">불러오는 중…</p>}
      {classes?.length === 0 && <p className="muted">이 날짜에 수업이 있는 반이 없습니다.</p>}

      <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
        {classes?.map((c) => {
          const open = openId === c.classId;
          const all = c.briefings.map((b) => b.text).join(`\n\n${"-".repeat(40)}\n\n`);
          return (
            <div key={c.classId} style={{ border: "1px solid var(--border, #e5e7eb)", borderRadius: 8, padding: 12 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                {(() => {
                  const keys = c.periods.filter((p) => !p.recorded).map((p) => `${c.classId}|${p.period}`);
                  if (c.complete || !canNotify) return <strong>{c.complete ? "✅" : "⬜"} {c.className}</strong>;
                  const all = keys.every((k) => selected.has(k));
                  return (
                    <label style={{ display: "flex", alignItems: "center", gap: 6, margin: 0, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={all}
                        onChange={() =>
                          setSelected((cur) => {
                            const next = new Set(cur);
                            keys.forEach((k) => (all ? next.delete(k) : next.add(k)));
                            return next;
                          })
                        }
                      />
                      <strong>{c.className}</strong>
                    </label>
                  );
                })()}
                <span className="muted" style={{ fontSize: 13, display: "flex", flexWrap: "wrap", gap: 10 }}>
                  {c.periods.map((p) => {
                    const label = `${p.period || "수업"} ${p.recorded ? "✅" : "미입력"}${p.teacher ? `(${p.teacher})` : ""}`;
                    const k = `${c.classId}|${p.period}`;
                    return p.recorded || !canNotify ? (
                      <span key={k}>{label}</span>
                    ) : (
                      <label key={k} style={{ display: "flex", alignItems: "center", gap: 4, margin: 0, fontWeight: 400, cursor: "pointer" }}>
                        <input type="checkbox" checked={selected.has(k)} onChange={() => toggle(k)} />
                        {label}
                      </label>
                    );
                  })}
                </span>
                <span style={{ flex: 1 }} />
                {c.briefings.length > 0 && (
                  <>
                    <button type="button" className="secondary" onClick={() => setOpenId(open ? null : c.classId)}>
                      {open ? "접기" : `학생별 보기 (${c.briefings.length}명)`}
                    </button>
                    <button type="button" onClick={() => copy(`all-${c.classId}`, all)}>
                      {copied === `all-${c.classId}` ? "복사됨" : "전체 복사"}
                    </button>
                  </>
                )}
              </div>
              {!c.complete && c.briefings.length > 0 && (
                <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>⚠️ 아직 입력 안 된 교시가 있어 그 교시 내용은 빠져 있습니다.</p>
              )}
              {open && (
                <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                  {c.briefings.map((b) => (
                    <div key={b.studentId} style={{ background: "var(--muted-bg, #f8fafc)", borderRadius: 6, padding: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong>{b.studentName}</strong>
                        <button type="button" className="secondary" onClick={() => copy(b.studentId + c.classId, b.text)}>
                          {copied === b.studentId + c.classId ? "복사됨" : "복사"}
                        </button>
                      </div>
                      <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit", fontSize: 13, margin: "6px 0 0" }}>{b.text}</pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
