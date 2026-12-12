import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi } from '@/lib/i18n'
import type { ReactNode } from "react";
import { useI18n } from '@/lib/i18n';
import {
  ChevronDown,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Droplets,
  MapPin,
  Sun,
  Wind,
} from "lucide-react";
import "./weather-card.css";

export interface WeatherCurrentData {
  temperature_c: number | null;
  apparent_temperature_c: number | null;
  weather_code: number | null;
  condition: string;
  humidity_pct: number | null;
  wind_speed_kmh: number | null;
  precipitation_mm: number | null;
  temp_unit: string;
  wind_unit: string;
  observed_at: string | null;
}

export interface WeatherDayData {
  date: string;
  weather_code: number | null;
  condition: string;
  low_c: number | null;
  high_c: number | null;
  precipitation_probability_pct: number | null;
}

export interface WeatherData {
  schema_version: 1;
  kind: "weather";
  city: string;
  region: string | null;
  country_code: string | null;
  location_source: string | null;
  provider: string;
  fetched_at: string | null;
  timezone: string | null;
  current: WeatherCurrentData;
  today_high_c: number | null;
  today_low_c: number | null;
  precipitation_probability_pct: number | null;
  daily: WeatherDayData[];
  summary?: string | null;
}

const LOCATION_SOURCE_LABELS: Record<string, string> = {
  get ip() { return translateUi("IP 估算", "IP estimate") },
  get client_ip() { return translateUi("IP 估算", "IP estimate") },
  get browser() { return translateUi("浏览器大致定位", "Approximate browser location") },
  get android() { return translateUi("Android 大致定位", "Approximate Android location") },
  get manual() { return translateUi("手动选择城市", "Choose city manually") },
  get user_city() { return translateUi("指定城市", "Selected city") },
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function wmoConditionLabel(code: number | null): string {
  if (code == null || !Number.isFinite(code)) return "";
  const value = Math.round(code);
  if (value === 0) return translateUi("晴", "Clear");
  if (value === 1) return translateUi("大部晴", "Mostly clear");
  if (value === 2) return translateUi("多云", "Partly cloudy");
  if (value === 3) return translateUi("阴", "Overcast");
  if (value === 45 || value === 48) return translateUi("雾", "Fog");
  if (value >= 51 && value <= 57) return translateUi("毛毛雨", "Drizzle");
  if (value >= 61 && value <= 67) return translateUi("雨", "Rain");
  if (value >= 71 && value <= 77) return translateUi("雪", "Snow");
  if (value >= 80 && value <= 82) return translateUi("阵雨", "Rain showers");
  if (value === 85 || value === 86) return translateUi("阵雪", "Snow showers");
  if (value >= 95 && value <= 99) return translateUi("雷雨", "Thunderstorms");
  return "";
}

function cleanCityLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const segments = trimmed
    .split("·")
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length >= 2 && /^[A-Za-z]{2}$/.test(segments[segments.length - 1])) {
    return segments[0];
  }
  return segments[0] ?? trimmed;
}

export function normalizeWeatherData(raw: unknown): WeatherData | null {
  const snap = asRecord(raw);
  if (!Object.keys(snap).length) return null;

  // Already normalized WeatherData (either top-level or nested under snapshot.weather_data)
  const embedded = asRecord(snap.weather_data);
  if (embedded.kind === "weather" && asRecord(embedded.current)) {
    const cur = asRecord(embedded.current);
    const dailyList = Array.isArray(embedded.daily)
      ? embedded.daily
          .map((item): WeatherDayData | null => {
            const row = asRecord(item);
            const date = asString(row.date);
            if (!date) return null;
            const code = asFiniteNumber(row.weather_code);
            return {
              date,
              weather_code: code == null ? null : Math.round(code),
              condition: asString(row.condition) || wmoConditionLabel(code),
              low_c: asFiniteNumber(row.low_c),
              high_c: asFiniteNumber(row.high_c),
              precipitation_probability_pct: asFiniteNumber(row.precipitation_probability_pct),
            };
          })
          .filter((item): item is WeatherDayData => item !== null)
      : [];
    const code = asFiniteNumber(cur.weather_code);
    const firstDay = dailyList[0];
    return {
      schema_version: 1,
      kind: "weather",
      city: cleanCityLabel(asString(embedded.city) || asString(snap.location)),
      region: asString(embedded.region) || asString(snap.region) || null,
      country_code: asString(embedded.country_code) || asString(snap.country_code) || null,
      location_source:
        asString(embedded.location_source) || asString(snap.location_source) || null,
      provider: asString(embedded.provider) || asString(snap.provider),
      fetched_at: asString(embedded.fetched_at) || asString(snap.fetched_at) || null,
      timezone: asString(embedded.timezone) || asString(snap.timezone) || null,
      current: {
        temperature_c: asFiniteNumber(cur.temperature_c),
        apparent_temperature_c: asFiniteNumber(cur.apparent_temperature_c),
        weather_code: code == null ? null : Math.round(code),
        condition: asString(cur.condition) || wmoConditionLabel(code),
        humidity_pct: asFiniteNumber(cur.humidity_pct),
        wind_speed_kmh: asFiniteNumber(cur.wind_speed_kmh),
        precipitation_mm: asFiniteNumber(cur.precipitation_mm),
        temp_unit: asString(cur.temp_unit) || "°C",
        wind_unit: asString(cur.wind_unit) || "km/h",
        observed_at: asString(cur.observed_at) || null,
      },
      today_high_c: asFiniteNumber(embedded.today_high_c) ?? firstDay?.high_c ?? null,
      today_low_c: asFiniteNumber(embedded.today_low_c) ?? firstDay?.low_c ?? null,
      precipitation_probability_pct:
        asFiniteNumber(embedded.precipitation_probability_pct) ??
        firstDay?.precipitation_probability_pct ??
        null,
      daily: dailyList,
      summary: asString(snap.summary) || null,
    };
  }

  // Legacy trusted-component weather_card props: { location, condition, temperature_c, high_c, low_c, summary, unit }
  if (typeof snap.temperature_c === "number" && typeof snap.location === "string") {
    const unit = snap.unit === "F" ? "°F" : "°C";
    return {
      schema_version: 1,
      kind: "weather",
      city: cleanCityLabel(snap.location),
      region: null,
      country_code: null,
      location_source: null,
      provider: asString(snap.provider),
      fetched_at: asString(snap.fetched_at) || null,
      timezone: null,
      current: {
        temperature_c: asFiniteNumber(snap.temperature_c),
        apparent_temperature_c: null,
        weather_code: null,
        condition: asString(snap.condition),
        humidity_pct: null,
        wind_speed_kmh: null,
        precipitation_mm: null,
        temp_unit: unit,
        wind_unit: "km/h",
        observed_at: null,
      },
      today_high_c: asFiniteNumber(snap.high_c),
      today_low_c: asFiniteNumber(snap.low_c),
      precipitation_probability_pct: null,
      daily: [],
      summary: asString(snap.summary) || null,
    };
  }

  // Raw Open-Meteo snapshot (legacy historical card.service snapshot)
  if (snap.kind !== "weather" && !asRecord(snap.current).temperature_2m) {
    return null;
  }
  const cur = asRecord(snap.current);
  const curUnits = asRecord(snap.current_units);
  const daily = asRecord(snap.daily);
  const times = Array.isArray(daily.time) ? daily.time : [];
  const codes = Array.isArray(daily.weather_code) ? daily.weather_code : [];
  const mins = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min : [];
  const maxs = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max : [];
  const precips = Array.isArray(daily.precipitation_probability_max)
    ? daily.precipitation_probability_max
    : [];

  const dailyItems: WeatherDayData[] = [];
  for (let i = 0; i < Math.min(times.length, 7); i += 1) {
    const date = asString(times[i]);
    if (!date) continue;
    const dayCode = asFiniteNumber(codes[i]);
    dailyItems.push({
      date,
      weather_code: dayCode == null ? null : Math.round(dayCode),
      condition: wmoConditionLabel(dayCode),
      low_c: asFiniteNumber(mins[i]),
      high_c: asFiniteNumber(maxs[i]),
      precipitation_probability_pct: asFiniteNumber(precips[i]),
    });
  }

  const code = asFiniteNumber(cur.weather_code);
  const firstDay = dailyItems[0];
  return {
    schema_version: 1,
    kind: "weather",
    city: cleanCityLabel(asString(snap.location)),
    region: asString(snap.region) || null,
    country_code: asString(snap.country_code) || null,
    location_source: asString(snap.location_source) || null,
    provider: asString(snap.provider),
    fetched_at: asString(snap.fetched_at) || null,
    timezone: asString(snap.timezone) || null,
    current: {
      temperature_c: asFiniteNumber(cur.temperature_2m),
      apparent_temperature_c: asFiniteNumber(cur.apparent_temperature),
      weather_code: code == null ? null : Math.round(code),
      condition: wmoConditionLabel(code),
      humidity_pct: asFiniteNumber(cur.relative_humidity_2m),
      wind_speed_kmh: asFiniteNumber(cur.wind_speed_10m),
      precipitation_mm: asFiniteNumber(cur.precipitation),
      temp_unit: asString(curUnits.temperature_2m) || "°C",
      wind_unit: asString(curUnits.wind_speed_10m) || "km/h",
      observed_at: asString(cur.time) || null,
    },
    today_high_c: firstDay?.high_c ?? null,
    today_low_c: firstDay?.low_c ?? null,
    precipitation_probability_pct: firstDay?.precipitation_probability_pct ?? null,
    daily: dailyItems,
    summary: null,
  };
}

function formatTemp(value: number | null, rounded = false): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (rounded || Number.isInteger(value)) return `${Math.round(value)}°`;
  return `${value.toFixed(1)}°`;
}

function formatUpdatedClock(fetchedAt: string | null, timezone: string | null): string {
  if (!fetchedAt) return "";
  const dt = new Date(fetchedAt);
  if (!Number.isFinite(dt.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(uiLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(dt);
  } catch {
    return new Intl.DateTimeFormat(uiLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
  }
}

function isoDateInTimezone(date: Date, timezone: string | null): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(timezone ? { timeZone: timezone } : {}),
    }).formatToParts(date);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fall back to UTC ISO date
  }
  return date.toISOString().slice(0, 10);
}

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function formatForecastDayLabel(
  isoDay: string,
  index: number,
  fetchedAt: string | null,
  timezone: string | null,
): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!match) return isoDay;
  const dayUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const anchorDate = fetchedAt ? new Date(fetchedAt) : null;
  if (anchorDate && Number.isFinite(anchorDate.getTime())) {
    const anchorIso = isoDateInTimezone(anchorDate, timezone);
    const anchorMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchorIso);
    if (anchorMatch) {
      const anchorUtc = Date.UTC(
        Number(anchorMatch[1]),
        Number(anchorMatch[2]) - 1,
        Number(anchorMatch[3]),
      );
      const diffDays = Math.round((dayUtc - anchorUtc) / 86_400_000);
      if (diffDays === 0) return translateUi("今天", "Today");
      if (diffDays === 1) return translateUi("明天", "Tomorrow");
    }
  } else if (index === 0) {
    return translateUi("今天", "Today");
  }
  const weekday = new Date(dayUtc).getUTCDay();
  if (uiLocale() === 'en-US') {
    return new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(new Date(dayUtc));
  }
  return WEEKDAY_ZH[weekday] ?? isoDay;
}

function forecastHeading(count: number): string {
  if (count <= 1) return translateUi("今日预报", "Today's forecast");
  if (count === 3) return translateUi("未来三天", "Next three days");
  return translateUi("未来 {v0} 天", "Next {v0} days", { v0: String(count) });
}

function tempBarGradient(low: number, high: number): string {
  if (high <= 8) return "linear-gradient(90deg, #60A5FA 0%, #38BDF8 100%)";
  if (low <= 5 && high >= 16) return "linear-gradient(90deg, #60A5FA 0%, #F59E0B 100%)";
  if (high >= 28) return "linear-gradient(90deg, #F59E0B 0%, #F97316 100%)";
  return "linear-gradient(90deg, #EAB308 0%, #F59E0B 100%)";
}

function WeatherGlyph({
  code,
  condition,
  size,
}: {
  code: number | null;
  condition: string;
  size: number;
}) {
  const resolved = code != null ? Math.round(code) : null;
  const strokeWidth = size >= 32 ? 1.75 : 2;

  if (resolved === 0 || resolved === 1 || (!resolved && condition.includes("晴") && !condition.includes("多云"))) {
    return (
      <Sun
        aria-hidden="true"
        size={size}
        strokeWidth={strokeWidth}
        color="#F59E0B"
        fill="rgba(251, 191, 36, 0.35)"
      />
    );
  }
  if (resolved === 2 || (!resolved && condition.includes("多云"))) {
    return <CloudSun aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#F59E0B" />;
  }
  if (resolved === 45 || resolved === 48 || (!resolved && condition.includes("雾"))) {
    return <CloudFog aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#94A3B8" />;
  }
  if (
    (resolved != null && resolved >= 95 && resolved <= 99) ||
    (!resolved && condition.includes("雷"))
  ) {
    return (
      <CloudLightning aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#8B5CF6" />
    );
  }
  if (
    (resolved != null && ((resolved >= 71 && resolved <= 77) || resolved === 85 || resolved === 86)) ||
    (!resolved && condition.includes("雪"))
  ) {
    return <CloudSnow aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#60A5FA" />;
  }
  if (
    (resolved != null && resolved >= 51 && resolved <= 57) ||
    (!resolved && condition.includes("毛毛雨"))
  ) {
    return (
      <CloudDrizzle aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#38BDF8" />
    );
  }
  if (
    (resolved != null && ((resolved >= 61 && resolved <= 67) || (resolved >= 80 && resolved <= 82))) ||
    (!resolved && condition.includes("雨"))
  ) {
    return <CloudRain aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#0EA5E9" />;
  }
  return <Cloud aria-hidden="true" size={size} strokeWidth={strokeWidth} color="#94A3B8" />;
}

export interface WeatherCardProps {
  data?: unknown;
  loading?: boolean;
  error?: string | null;
  interactive?: boolean;
  editingLocation?: boolean;
  onToggleLocation?: () => void;
  locationEditor?: ReactNode;
  actions?: ReactNode;
  ariaLabel?: string;
}

export function WeatherCard({
  data,
  loading = false,
  error = null,
  interactive = false,
  editingLocation = false,
  onToggleLocation,
  locationEditor,
  actions,
  ariaLabel = translateUi("天气预报", "Weather forecast"),
}: WeatherCardProps) {
  const { isEn } = useI18n();
  const normalized = normalizeWeatherData(data);
  const weather = normalized && isEn ? {
    ...normalized,
    current: { ...normalized.current, condition: wmoConditionLabel(normalized.current.weather_code) || normalized.current.condition },
    daily: normalized.daily.map(day => ({ ...day, condition: wmoConditionLabel(day.weather_code) || day.condition })),
  } : normalized;

  if (loading && !weather) {
    return (
      <section aria-label={ariaLabel} className="lg-weather" aria-busy="true">
        <div className="lg-weather__top">
          <div className="lg-weather__skeleton-bar" style={{ width: 88 }} />
          <span className="lg-weather__badge">{translateUi("正在查询…", "Checking…")}</span>
        </div>
        <div className="lg-weather__skeleton-temp" />
        <div className="lg-weather__skeleton-bar" style={{ width: "65%" }} />
      </section>
    );
  }

  if (!weather) {
    return (
      <section aria-label={ariaLabel} className="lg-weather">
        <div className="lg-weather__top">
          <span className="lg-weather__city-static">
            <MapPin aria-hidden="true" className="size-4" />
            <span>{translateUi("当地天气", "Local weather")}</span>
          </span>
          <span className="lg-weather__badge">{translateUi("需要位置", "Location needed")}</span>
        </div>
        <p className="lg-weather__summary" role={error ? "alert" : "status"}>
          {error || translateUi("尚未取得可用位置，请使用设备定位或手动选择城市。", "No location available. Use device location or choose a city.")}
        </p>
        {locationEditor ? <div className="lg-weather__editor-controls">{locationEditor}</div> : null}
      </section>
    );
  }

  const cityLabel = weather.city || translateUi("当地天气", "Local weather");
  const sourceLabel =
    weather.location_source && Object.hasOwn(LOCATION_SOURCE_LABELS, weather.location_source)
      ? LOCATION_SOURCE_LABELS[weather.location_source]
      : null;
  const updatedClock = formatUpdatedClock(weather.fetched_at, weather.timezone);
  const footerLeft = [weather.provider, updatedClock ? translateUi("{v0} 更新", "Updated {v0}", { v0: String(updatedClock) }) : ""]
    .filter(Boolean)
    .join(" · ");
  const statusBadge = loading ? translateUi("更新中…", "Updating…") : interactive ? translateUi("实时天气", "Live weather") : translateUi("历史快照", "Historical snapshot");

  const days = weather.daily;
  const lows = days.map((d) => d.low_c).filter((v): v is number => v != null);
  const highs = days.map((d) => d.high_c).filter((v): v is number => v != null);
  const scaleMin = lows.length ? Math.min(...lows) : 0;
  const scaleMax = highs.length ? Math.max(...highs) : 1;
  const scaleSpan = Math.max(scaleMax - scaleMin, 1);

  const canEditLocation = Boolean(interactive && onToggleLocation);

  return (
    <section aria-label={ariaLabel} className="lg-weather" aria-busy={loading || undefined}>
      <div className="lg-weather__top">
        {canEditLocation ? (
          <button
            type="button"
            className="lg-weather__city-btn"
            aria-label={translateUi("修改位置", "Change location")}
            aria-expanded={editingLocation}
            title={sourceLabel ? `修改位置（当前：${sourceLabel}）` : translateUi("修改位置", "Change location")}
            onClick={onToggleLocation}
          >
            <MapPin aria-hidden="true" className="size-4 shrink-0" />
            <span className="lg-weather__city-name">{cityLabel}</span>
            <ChevronDown aria-hidden="true" className="lg-weather__city-chevron size-3.5" />
          </button>
        ) : (
          <span
            className="lg-weather__city-static"
            title={sourceLabel ? `位置来源：${sourceLabel}` : undefined}
          >
            <MapPin aria-hidden="true" className="size-4 shrink-0" />
            <span className="lg-weather__city-name">{cityLabel}</span>
          </span>
        )}
        <span className="lg-weather__badge">{statusBadge}</span>
      </div>

      {error ? (
        <p role="alert" className="lg-weather__summary text-destructive">
          {error}
        </p>
      ) : null}

      <div className="lg-weather__hero">
        <div className="lg-weather__primary">
          <div className="lg-weather__temp-row">
            <span className="lg-weather__temp">{formatTemp(weather.current.temperature_c)}</span>
            {(weather.current.condition || weather.current.apparent_temperature_c != null) && (
              <div className="lg-weather__status-stack">
                {weather.current.condition ? (
                  <strong className="lg-weather__condition">{weather.current.condition}</strong>
                ) : null}
                {weather.current.apparent_temperature_c != null ? (
                  <span className="lg-weather__feels">
                    {translateUi("体感", "Feels like")} {formatTemp(weather.current.apparent_temperature_c)}
                  </span>
                ) : null}
              </div>
            )}
          </div>

          {(weather.today_high_c != null || weather.today_low_c != null) && (
            <div className="lg-weather__hl">
              {weather.today_high_c != null ? (
                <span>最高 {formatTemp(weather.today_high_c, true)}</span>
              ) : null}
              {weather.today_low_c != null ? (
                <span>最低 {formatTemp(weather.today_low_c, true)}</span>
              ) : null}
            </div>
          )}
        </div>

        <div className="lg-weather__icon-wrap">
          <WeatherGlyph
            code={weather.current.weather_code}
            condition={weather.current.condition}
            size={48}
          />
        </div>
      </div>

      {(weather.current.humidity_pct != null || weather.current.wind_speed_kmh != null) && (
        <div className="lg-weather__metrics">
          {weather.current.humidity_pct != null ? (
            <span className="lg-weather__metric">
              <Droplets aria-hidden="true" className="lg-weather__metric-icon size-3.5" />
              <span className="lg-weather__metric-label">{translateUi("湿度", "Humidity")}</span>
              <span>{Math.round(weather.current.humidity_pct)}%</span>
            </span>
          ) : null}
          {weather.current.wind_speed_kmh != null ? (
            <span className="lg-weather__metric">
              <Wind aria-hidden="true" className="lg-weather__metric-icon size-3.5" />
              <span className="lg-weather__metric-label">{translateUi("风速", "Wind speed")}</span>
              <span>
                {weather.current.wind_speed_kmh} {weather.current.wind_unit}
              </span>
            </span>
          ) : null}
        </div>
      )}

      {weather.summary ? <p className="lg-weather__summary">{weather.summary}</p> : null}

      {editingLocation && locationEditor ? (
        <div className="lg-weather__editor">
          {sourceLabel ? (
            <div className="lg-weather__editor-meta">
              <span>{translateUi("当前来源：", "Current source: ")}{sourceLabel}</span>
            </div>
          ) : null}
          <div className="lg-weather__editor-controls">{locationEditor}</div>
        </div>
      ) : null}

      {days.length > 0 ? (
        <div className="lg-weather__forecast">
          <p className="lg-weather__forecast-title">{forecastHeading(days.length)}</p>
          <ul className="lg-weather__forecast-list">
            {days.map((day, index) => {
              const low = day.low_c ?? scaleMin;
              const high = day.high_c ?? scaleMax;
              const leftPct = Math.max(0, Math.min(100, ((low - scaleMin) / scaleSpan) * 100));
              const widthPct = Math.max(
                10,
                Math.min(100 - leftPct, ((Math.max(high, low) - low) / scaleSpan) * 100),
              );
              return (
                <li key={day.date} className="lg-weather__forecast-row">
                  <time dateTime={day.date} className="lg-weather__day-label">
                    {formatForecastDayLabel(day.date, index, weather.fetched_at, weather.timezone)}
                  </time>
                  <span className="lg-weather__day-icon" title={day.condition || undefined}>
                    <WeatherGlyph code={day.weather_code} condition={day.condition} size={16} />
                  </span>
                  <span className="lg-weather__day-low">{formatTemp(day.low_c, true)}</span>
                  <span className="lg-weather__bar-track" aria-hidden="true">
                    <span
                      className="lg-weather__bar-fill"
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                        background: tempBarGradient(low, high),
                      }}
                    />
                  </span>
                  <span className="lg-weather__day-high">{formatTemp(day.high_c, true)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {actions ? <div className="message-component__actions">{actions}</div> : null}

      {(footerLeft || weather.precipitation_probability_pct != null || sourceLabel) && (
        <footer className="lg-weather__footer">
          <span>
            {footerLeft || (sourceLabel ? `位置来源：${sourceLabel}` : "")}
            {footerLeft && sourceLabel ? (
              <span className="sr-only"> {translateUi("· 位置来源：", "· Location source: ")}{sourceLabel}</span>
            ) : null}
          </span>
          {weather.precipitation_probability_pct != null ? (
            <span>{translateUi("降雨概率", "Chance of rain")} {Math.round(weather.precipitation_probability_pct)}%</span>
          ) : null}
        </footer>
      )}
    </section>
  );
}
