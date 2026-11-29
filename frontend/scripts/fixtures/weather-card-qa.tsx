import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { authStore } from "../../src/api/auth-store";
import { AuthContext, type AuthContextValue } from "../../src/features/auth/auth-context-value";
import { NativeWidget } from "../../src/features/chat/native-widget";
import { WeatherCard } from "../../src/features/chat/weather-card";
import "../../src/index.css";

const workspaceId = "weather-qa";
authStore.setSession({ workspaceId, userId: "qa", accessToken: "fake" });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const hangzhouSnapshot = {
  kind: "weather",
  location: "杭州 · CN",
  location_source: "ip",
  provider: "Open-Meteo",
  fetched_at: "2026-11-28T15:43:00Z",
  timezone: "Asia/Shanghai",
  current: {
    temperature_2m: 7.7,
    apparent_temperature: 5.7,
    relative_humidity_2m: 67,
    wind_speed_10m: 0.9,
    weather_code: 0,
  },
  current_units: { temperature_2m: "°C", wind_speed_10m: "km/h" },
  daily: {
    time: ["2026-11-28", "2026-11-29", "2026-11-30"],
    weather_code: [0, 0, 0],
    temperature_2m_min: [7, 4, 6],
    temperature_2m_max: [18, 16, 23],
    precipitation_probability_max: [0, 10, 0],
  },
  daily_units: { precipitation_probability_max: "%" },
};

const rainySnapshot = {
  kind: "weather",
  location: "上海",
  location_source: "manual",
  provider: "Open-Meteo",
  fetched_at: "2026-11-28T06:15:00Z",
  timezone: "Asia/Shanghai",
  current: {
    temperature_2m: 11.4,
    apparent_temperature: 9.2,
    relative_humidity_2m: 88,
    wind_speed_10m: 14.2,
    weather_code: 63,
  },
  current_units: { temperature_2m: "°C", wind_speed_10m: "km/h" },
  daily: {
    time: ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"],
    weather_code: [63, 2, 0, 3],
    temperature_2m_min: [8, 6, 5, 7],
    temperature_2m_max: [14, 15, 19, 13],
    precipitation_probability_max: [85, 20, 5, 30],
  },
  daily_units: { precipitation_probability_max: "%" },
};

function Demo() {
  const [dark, setDark] = useState(false);
  const [readOnly, setReadOnly] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h1 className="text-base font-semibold">LearnGraph WeatherCard 原生组件预览</h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium"
            onClick={() => setDark((v) => !v)}
          >
            {dark ? "切换浅色" : "切换深色"}
          </button>
          <button
            type="button"
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium"
            onClick={() => setReadOnly((v) => !v)}
          >
            {readOnly ? "切换实时交互" : "切换历史只读"}
          </button>
        </div>
      </header>

      <section className="space-y-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          1. NativeWidget（杭州 · 示例数据，点击城市名可切换位置）
        </h2>
        <NativeWidget
          partId="weather-hangzhou"
          interactive={!readOnly}
          data={{
            widget: "card.service",
            version: 1,
            state_mode: "snapshot",
            resource: { session_id: "demo" },
            snapshot: hangzhouSnapshot,
          }}
        />
      </section>

      <section className="space-y-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          2. 多日雨天与温度区间对比（上海 · 4 天预报）
        </h2>
        <WeatherCard data={rainySnapshot} interactive={!readOnly} />
      </section>

      <section className="space-y-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          3. 边界状态（加载中 / 定位失败）
        </h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <WeatherCard loading />
          <WeatherCard data={null} error="暂时无法获取设备位置，请手动选择城市。" />
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={{ workspaceId } as AuthContextValue}>
    <QueryClientProvider client={client}>
      <Demo />
    </QueryClientProvider>
  </AuthContext.Provider>,
);
