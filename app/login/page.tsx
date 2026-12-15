"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Image from "next/image";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [ssoEnabled, setSsoEnabled] = useState(false);
  const ssoError = params.get("sso_error");

  useEffect(() => {
    fetch("/api/sso/status")
      .then((r) => r.json())
      .then((d: { enabled?: boolean }) => setSsoEnabled(!!d.enabled))
      .catch(() => setSsoEnabled(false));
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), pin }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "로그인에 실패했습니다.");
        return;
      }
      const defaultPath = "/director";
      router.push(data.mustChangePin ? "/change-pin" : params.get("next") ?? defaultPath);
      router.refresh();
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-shell">
      <form className="login-box" onSubmit={handleSubmit}>
        <Image src="/logo.png" alt="" width={843} height={157} priority className="login-logo" />
        <h1>{process.env.NEXT_PUBLIC_BRANCH_NAME ?? "이그잼영어학원"}</h1>
        <p className="muted">직원 로그인</p>

        {ssoEnabled && (
          <>
            {/* 페이지 이동(라우터 아님): 서버가 IdP로 리다이렉트한다 */}
            <button
              type="button"
              style={{ width: "100%", minHeight: 52, marginTop: 16, fontSize: 17, fontWeight: 700, background: "var(--primary)", color: "#fff", border: "none" }}
              onClick={() => {
                window.location.href = `/api/sso/start?next=${encodeURIComponent(params.get("next") ?? "/director")}`;
              }}
            >
              학원 통합 로그인
            </button>
            <p className="muted" style={{ textAlign: "center", fontSize: 13, margin: "6px 0 0" }}>통합 로그인 아이디·비밀번호로 한 번에</p>
            <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "20px 0 4px", color: "var(--muted)", fontSize: 13 }}>
              <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
              또는 이름·PIN으로 로그인
              <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>
          </>
        )}

        <label htmlFor="name">이름</label>
        <input
          id="name"
          type="text"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />

        <label htmlFor="pin">PIN (4~6자리)</label>
        <input
          id="pin"
          type="password"
          inputMode="numeric"
          pattern="\d{4,6}"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
          required
        />

        {error && <p className="error-text">{error}</p>}
        {ssoError && (
          <p className="error-text">
            {ssoError === "disabled" ? "통합 로그인이 꺼져 있습니다." : ssoError === "unavailable" ? "통합 로그인 서버에 연결하지 못했습니다." : ssoError}
          </p>
        )}

        <div style={{ marginTop: 20 }}>
          <button type="submit" className={ssoEnabled ? "secondary" : undefined} disabled={loading || !name.trim()} style={{ width: "100%" }}>
            {loading ? "확인 중..." : "로그인"}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
