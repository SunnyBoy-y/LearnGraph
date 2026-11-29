import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import "./src/index.css";
import { MessageLink } from "./src/components/chat/message-link";
import { applyAppearance, type ColorTheme, type ThemeMode } from "./src/lib/appearance";

function RouteStatus() {
  const location = useLocation();
  return (
    <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
      当前路由：<code>{location.pathname}{location.search}</code>
    </div>
  );
}

function PreviewApp() {
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [colorTheme, setColorTheme] = useState<ColorTheme>("forest");

  useEffect(() => {
    applyAppearance({ theme, colorTheme, customColor: "#087f65" }, false);
  }, [theme, colorTheme]);

  return (
    <MemoryRouter initialEntries={["/w/ws-demo/chat/current"]}>
      <div style={{ minHeight: "100vh", background: "var(--background)", color: "var(--foreground)", padding: "32px 20px" }}>
        <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12, paddingBottom: 12, borderBottom: "1px solid var(--border)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 15 }}>会话跳转链接 · 真实 MessageLink 渲染预览</strong>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
              {(["forest", "ocean", "mono"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setColorTheme(mode)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border)",
                    background: colorTheme === mode ? "var(--primary)" : "var(--card)",
                    color: colorTheme === mode ? "var(--primary-foreground)" : "var(--foreground)",
                    cursor: "pointer",
                  }}
                >
                  {mode === "forest" ? "松绿" : mode === "ocean" ? "海蓝" : "石墨"}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setTheme((prev) => (prev === "light" ? "dark" : "light"))}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: "1px solid var(--border)",
                  background: "var(--card)",
                  color: "var(--foreground)",
                  cursor: "pointer",
                }}
              >
                {theme === "light" ? "切换暗色" : "切换浅色"}
              </button>
            </div>
          </div>

          <div className="is-assistant" style={{ padding: "20px 24px", borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)", lineHeight: 1.8, fontSize: 15 }}>
            <p style={{ margin: "0 0 12px" }}>
              找到啦！是在会话 <strong>《我是谁》</strong> 里说的（时间是 2026-08-22 23:41 UTC）：
            </p>
            <p style={{ margin: "0 0 12px" }}>
              <MessageLink href="/w/ws-demo/chat/session-who-am-i?message=msg-horse">
                我是谁
              </MessageLink>
              {" — 我是属马的，今年8月份我的运势怎么样"}
            </p>
            <p style={{ margin: "0 0 12px" }}>
              整句作为链接时：
              <MessageLink href="/w/ws-demo/chat/session-who-am-i?message=msg-horse-full">
                《我是谁》— 我是属马的，今年8月份我的运势怎么样
              </MessageLink>
            </p>
            <p style={{ margin: 0, color: "var(--muted-foreground)", fontSize: 13.5 }}>
              对比普通外链：
              <MessageLink href="https://react.dev/reference/react">React 官方文档</MessageLink>
            </p>
          </div>

          <RouteStatus />
        </div>
      </div>
    </MemoryRouter>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PreviewApp />
  </React.StrictMode>,
);
