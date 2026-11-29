import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WeatherCard, normalizeWeatherData } from "./weather-card";
import { MessagePartRenderer } from "@/components/chat/message-part-renderer";
import type { MessagePart } from "@/types/sessions";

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
  current_units: {
    temperature_2m: "°C",
    wind_speed_10m: "km/h",
  },
  daily: {
    time: ["2026-11-28", "2026-11-29", "2026-11-30"],
    weather_code: [0, 0, 0],
    temperature_2m_min: [7, 4, 6],
    temperature_2m_max: [18, 16, 23],
    precipitation_probability_max: [0, 10, 0],
  },
  daily_units: {
    precipitation_probability_max: "%",
  },
};

describe("WeatherCard", () => {
  it("normalizes legacy location strings and renders redesigned minimalist hierarchy", () => {
    const normalized = normalizeWeatherData(hangzhouSnapshot);
    expect(normalized?.city).toBe("杭州");
    expect(normalized?.daily).toHaveLength(3);

    const onToggle = vi.fn();
    render(
      <WeatherCard
        data={hangzhouSnapshot}
        interactive
        onToggleLocation={onToggle}
      />,
    );

    const region = screen.getByRole("region", { name: "天气预报" });
    expect(region).toBeInTheDocument();
    expect(screen.getByText("杭州")).toBeInTheDocument();
    expect(screen.queryByText("杭州 · CN")).not.toBeInTheDocument();
    expect(screen.getByText("7.7°")).toBeInTheDocument();
    expect(screen.getByText("晴")).toBeInTheDocument();
    expect(screen.getByText("体感 5.7°")).toBeInTheDocument();
    expect(screen.getByText("最高 18°")).toBeInTheDocument();
    expect(screen.getByText("最低 7°")).toBeInTheDocument();
    expect(screen.getByText("67%")).toBeInTheDocument();
    expect(screen.getByText("0.9 km/h")).toBeInTheDocument();
    expect(screen.getByText("未来三天")).toBeInTheDocument();
    expect(screen.getByText("今天")).toBeInTheDocument();
    expect(screen.getByText("明天")).toBeInTheDocument();
    expect(screen.getByText("周一")).toBeInTheDocument();
    expect(screen.getByText(/Open-Meteo · 23:43 更新/)).toBeInTheDocument();
    expect(screen.getByText("降雨概率 0%")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "修改位置" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("keeps historical snapshots read-only without edit buttons", () => {
    render(<WeatherCard data={hangzhouSnapshot} interactive={false} />);
    expect(screen.getByText("历史快照")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText("今天")).toBeInTheDocument();
  });

  it("renders loading, missing location, and partial data states without fabricating fields", () => {
    const { rerender } = render(<WeatherCard loading />);
    expect(screen.getByText("正在查询…")).toBeInTheDocument();

    rerender(<WeatherCard data={null} error="定位失败，请手动选择城市。" />);
    expect(screen.getByRole("alert")).toHaveTextContent("定位失败，请手动选择城市。");

    rerender(
      <WeatherCard
        data={{
          kind: "weather",
          location: "上海",
          provider: "Open-Meteo",
          current: { temperature_2m: 15, weather_code: 2 },
        }}
      />,
    );
    expect(screen.getByText("上海")).toBeInTheDocument();
    expect(screen.getByText("15°")).toBeInTheDocument();
    expect(screen.getByText("多云")).toBeInTheDocument();
    expect(screen.queryByText(/体感/)).not.toBeInTheDocument();
    expect(screen.queryByText(/湿度/)).not.toBeInTheDocument();
    expect(screen.queryByText(/降雨概率/)).not.toBeInTheDocument();
  });

  it("suppresses duplicate trusted weather_card component when native weather widget exists", () => {
    const nativePart: MessagePart = {
      id: "part-widget-1",
      type: "widget",
      status: "completed",
      content: "外部服务",
      data: {
        widget: "card.service",
        version: 1,
        state_mode: "snapshot",
        snapshot: hangzhouSnapshot,
      },
    };
    const duplicatePart: MessagePart = {
      id: "part-comp-1",
      type: "component",
      status: "completed",
      content: "杭州天气",
      data: {
        component_type: "weather_card",
        schema_version: "1.0",
        props: {
          location: "杭州",
          condition: "晴",
          temperature_c: 7.7,
        },
      },
    };

    const { container } = render(
      <MessagePartRenderer
        part={duplicatePart}
        siblingParts={[nativePart, duplicatePart]}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("hides legacy external-service news widget parts instead of rendering a fallback box", () => {
    const legacyNewsPart: MessagePart = {
      id: "part-widget-news-1",
      type: "widget",
      status: "completed",
      content: "外部服务",
      data: {
        widget: "card.service",
        version: 1,
        state_mode: "snapshot",
        snapshot: {
          kind: "news",
          provider: "中新网",
          fetched_at: "2026-11-29T01:08:10Z",
          coverage: "所选订阅源近期条目，不代表全部新闻",
          items: [
            {
              title: "测试新闻标题",
              url: "https://www.chinanews.com.cn/story",
              published_at: "2026-11-29T00:45:59Z",
            },
          ],
        },
      },
    };

    const { container } = render(
      <MessagePartRenderer part={legacyNewsPart} siblingParts={[legacyNewsPart]} />,
    );
    expect(container.innerHTML).toBe("");
  });
});
