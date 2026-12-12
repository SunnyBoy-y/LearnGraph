import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useContext, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Info, Loader2, MapPin, Search, X } from 'lucide-react';
import { apiClient } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { SettingRow, SettingsSection } from '@/features/settings/settings-primitives';
import { AuthContext } from '@/features/auth/auth-context-value';
import { clearDeviceLocation, clientLocation, locationScope, normalizeCity, requestDeviceLocation, type CitySelection, type ClientLocation, type LocationPreferences } from '@/lib/client-location';
import { useUserPreference, type Preference } from '@/lib/user-preferences';

type CityCandidate = {
  city: string;
  country_code?: string | null;
  country?: string | null;
  admin1?: string | null;
};

function formatCitySelection(city: CitySelection): string {
  return city.country_code ? `${city.city} · ${city.country_code}` : city.city;
}

function useLocationPreferences() {
  const auth = useContext(AuthContext);
  void auth?.workspaceId;
  void auth?.userId;
  const scope = locationScope();
  const client = clientLocation();
  const path = `/user-preferences/location/${encodeURIComponent(client?.client_id ?? '')}`;
  const query = useUserPreference<LocationPreferences>(path, auth?.workspaceId || undefined, Boolean(scope));
  const preferences = query.data?.value;
  useEffect(() => {
    if (preferences?.allow_device === false) clearDeviceLocation(scope);
  }, [preferences?.allow_device, scope]);
  async function save(changes: Partial<LocationPreferences>, signal?: AbortSignal) {
    if (!scope || scope !== locationScope()) throw new Error(translateUi("位置设置已取消。", "Location settings canceled."));
    const saved = await apiClient.patch<Preference<LocationPreferences>, Partial<LocationPreferences>>(path, changes, { headers: query.scope.headers, signal });
    query.accept(saved);
    if (!saved.value.allow_device) clearDeviceLocation(scope);
  }
  return { scope, headers: query.scope.headers, preferences, save, error: query.isError, reload: query.refetch };
}

function CityForm({ initial, disabled, label, onSelect }: {
  initial?: CitySelection; disabled?: boolean; label: string; onSelect: (value: CitySelection) => void;
}) {
  useUiLocale();
  const id = useId();
  const [city, setCity] = useState(initial?.city ?? '');
  const [country, setCountry] = useState(initial?.country_code ?? '');
  const value = normalizeCity(city, country);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (value && !disabled) onSelect(value);
  }
  return <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
    <label className="min-w-36 flex-1 space-y-1" htmlFor={`${id}-city`}>城市<Input id={`${id}-city`} maxLength={120} value={city} placeholder={translateUi("例如：杭州", "For example: London")} onChange={event => setCity(event.target.value)} /></label>
    <label className="w-36 space-y-1" htmlFor={`${id}-country`}>{translateUi("国家代码（可选）", "Country code (optional)")}<Input id={`${id}-country`} maxLength={2} value={country} placeholder={translateUi("例如：CN", "For example: GB")} onChange={event => setCountry(event.target.value)} /></label>
    <Button type="submit" size="sm" disabled={disabled || !value}>{label}</Button>
  </form>;
}

function CitySearchBox({
  selected,
  headers,
  disabled,
  autoFocus,
  onSelect,
}: {
  selected: CitySelection | null;
  headers?: Record<string, string>;
  disabled?: boolean;
  autoFocus?: boolean;
  onSelect: (value: CitySelection) => Promise<boolean>;
}) {
  useUiLocale();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(selected?.city ?? '');
  const [results, setResults] = useState<CityCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    setQuery(selected?.city ?? '');
    setDirty(false);
  }, [selected?.city, selected?.country_code]);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!dirty || !trimmed) {
      setResults([]);
      setSearching(false);
      setSearchError('');
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    setSearchError('');
    const timer = window.setTimeout(async () => {
      try {
        const data = await apiClient.get<{ items?: CityCandidate[] }>(
          `/location/cities?q=${encodeURIComponent(trimmed)}&limit=6`,
          { headers, signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const items = Array.isArray(data?.items) ? data.items : [];
        setResults(items);
        setActiveIndex(0);
        setOpen(true);
      } catch (err) {
        if (controller.signal.aborted) return;
        setResults([]);
        setSearchError(err instanceof Error ? err.message : translateUi("城市搜索暂时不可用，请稍后重试。", "City search is unavailable. Please try again later."));
        setOpen(true);
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [dirty, headers, query]);

  async function pick(candidate: CityCandidate) {
    const normalized = normalizeCity(candidate.city, candidate.country_code ?? undefined);
    if (!normalized || disabled) return;
    setOpen(false);
    setDirty(false);
    setQuery(normalized.city);
    const ok = await onSelect(normalized);
    if (!ok) setQuery(selected?.city ?? '');
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!open || results.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(current => (current + 1) % results.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(current => (current - 1 + results.length) % results.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = results[activeIndex];
      if (target) void pick(target);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  }

  return <div ref={containerRef} className="pb-3 pt-0.5">
    <div className="max-w-md">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={translateUi("搜索城市", "Search cities")}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          disabled={disabled}
          maxLength={120}
          value={query}
          placeholder={translateUi("搜索城市，例如：杭州、北京、Tokyo", "Search a city, such as London, New York or Tokyo")}
          className="pl-9 pr-9"
          onFocus={() => { if (dirty && (results.length > 0 || searchError)) setOpen(true); }}
          onKeyDown={handleKeyDown}
          onChange={event => {
            setQuery(event.target.value);
            setDirty(true);
            setOpen(true);
          }}
        />
        {searching ? (
          <Loader2 className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : query ? (
          <button
            type="button"
            aria-label={translateUi("清空搜索", "Clear search")}
            disabled={disabled}
            className="absolute right-2.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
            onClick={() => {
              setQuery('');
              setDirty(true);
              setResults([]);
              setSearchError('');
              setOpen(false);
              inputRef.current?.focus();
            }}
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {open && (searching || searchError || results.length > 0 || (dirty && query.trim().length > 0)) ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={translateUi("城市搜索结果", "City search results")}
          className="mt-1.5 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-sm"
        >
          {searching ? (
            <p className="px-3 py-2.5 text-xs text-muted-foreground">{translateUi("正在搜索城市…", "Searching cities…")}</p>
          ) : searchError ? (
            <p role="alert" className="px-3 py-2.5 text-xs text-destructive">{searchError}</p>
          ) : results.length === 0 ? (
            <p className="px-3 py-2.5 text-xs text-muted-foreground">{translateUi("未找到匹配的城市，请尝试输入其他名称。", "No matching cities. Try another name.")}</p>
          ) : (
            results.map((candidate, index) => {
              const isSelected = selected?.city === candidate.city && (selected.country_code ?? null) === (candidate.country_code ?? null);
              const subtitle = [candidate.admin1, candidate.country].filter(Boolean).join(' · ');
              return (
                <button
                  key={`${candidate.city}-${candidate.country_code ?? ''}-${candidate.admin1 ?? ''}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors ${index === activeIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => void pick(candidate)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{candidate.city}</span>
                    {subtitle ? <span className="block truncate text-xs text-muted-foreground">{subtitle}</span> : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    {candidate.country_code ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{candidate.country_code}</span> : null}
                    {isSelected ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
    <p className="mt-1.5 text-xs text-muted-foreground">
      {selected ? `当前默认城市：${formatCitySelection(selected)}` : translateUi("输入城市名并从候选结果中选择，将自动填充国家代码并保存。", "Enter a city and select a result to fill the country code and save.")}
    </p>
  </div>;
}

export function LocationSettings() {
  useUiLocale();
  const { scope, headers, preferences: prefs, save, error, reload } = useLocationPreferences();
  const idPrefix = useId();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [optimistic, setOptimistic] = useState<Partial<Pick<LocationPreferences, 'allow_ip' | 'allow_device'>>>({});
  const [selectingManual, setSelectingManual] = useState(false);
  useEffect(() => {
    setMessage('');
    setFailed(false);
    setOptimistic({});
    setSelectingManual(false);
  }, [scope]);
  if (!scope) return null;
  async function update(changes: Partial<LocationPreferences>, success: string): Promise<boolean> {
    if (typeof changes.allow_ip === 'boolean') setOptimistic(prev => ({ ...prev, allow_ip: changes.allow_ip }));
    if (typeof changes.allow_device === 'boolean') setOptimistic(prev => ({ ...prev, allow_device: changes.allow_device }));
    setBusy(true);
    setFailed(false);
    setMessage('');
    try {
      await save(changes);
      setMessage(success);
      if ('manual' in changes) setSelectingManual(false);
      return true;
    } catch (err) {
      setFailed(true);
      setMessage(err instanceof Error ? err.message : translateUi("无法保存位置设置，请重试。", "Unable to save location settings. Please retry."));
      return false;
    } finally {
      setOptimistic({});
      setBusy(false);
    }
  }
  const allowIp = optimistic.allow_ip ?? prefs?.allow_ip ?? true;
  const allowDevice = optimistic.allow_device ?? prefs?.allow_device ?? true;
  const defaultMode: 'auto' | 'manual' = prefs?.manual || selectingManual ? 'manual' : 'auto';

  function handleDefaultModeChange(next: string) {
    if (next === 'manual') {
      setSelectingManual(true);
      setFailed(false);
      setMessage('');
      return;
    }
    setSelectingManual(false);
    if (prefs?.manual) {
      void update({ manual: null }, translateUi("已切换为自动识别。", "Switched to automatic detection."));
    }
  }

  return <SettingsSection
    title={translateUi("位置服务", "Location services")}
    icon={<MapPin className="size-4 text-muted-foreground" aria-hidden="true" />}
    description={translateUi("为天气查询及其他需要位置的功能提供位置信息。", "Provide location for weather and other location-based features.")}
    divided
    ariaLabel={translateUi("位置服务", "Location services")}
  >
    {prefs ? <>
      <SettingRow
        title={translateUi("大致位置", "Approximate location")}
        description={translateUi("通过网络 IP 自动识别所在城市", "Detect your city using your IP address")}
        htmlFor={`${idPrefix}-allow-ip`}
      >
        <Switch
          id={`${idPrefix}-allow-ip`}
          aria-label={translateUi("大致位置", "Approximate location")}
          checked={allowIp}
          disabled={busy}
          onCheckedChange={checked => void update({ allow_ip: checked }, translateUi("已更新大致位置设置。", "Approximate location settings updated."))}
        />
      </SettingRow>
      <SettingRow
        title={translateUi("设备定位", "Device location")}
        description={translateUi("允许在需要时手动请求设备位置", "Allow requesting device location when needed")}
        htmlFor={`${idPrefix}-allow-device`}
      >
        <Switch
          id={`${idPrefix}-allow-device`}
          aria-label={translateUi("设备定位", "Device location")}
          checked={allowDevice}
          disabled={busy}
          onCheckedChange={checked => void update({ allow_device: checked }, translateUi("已更新设备定位设置。", "Device location settings updated."))}
        />
      </SettingRow>
      <SettingRow
        title={translateUi("默认位置", "Default location")}
        description={prefs.manual ? `未指定查询地点时使用 ${formatCitySelection(prefs.manual)}` : translateUi("未指定查询地点时使用的位置", "Used when no location is specified")}
        controlClassName="settings-row__control--compact"
      >
        <Select value={defaultMode} disabled={busy} onValueChange={handleDefaultModeChange}>
          <SelectTrigger aria-label={translateUi("默认位置", "Default location")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="auto">{translateUi("自动识别", "Detect automatically")}</SelectItem>
            <SelectItem value="manual">{translateUi("指定城市", "Selected city")}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      {defaultMode === 'manual' ? (
        <CitySearchBox
          selected={prefs.manual}
          headers={headers}
          disabled={busy}
          autoFocus={selectingManual && !prefs.manual}
          onSelect={manual => update({ manual }, `已保存默认城市：${formatCitySelection(manual)}。`)}
        />
      ) : null}
    </> : <p className="py-3 text-sm text-muted-foreground" role={error ? 'alert' : 'status'}>{error ? <>{translateUi("无法读取位置设置。", "Unable to load location settings.")}<Button size="sm" variant="ghost" onClick={() => void reload()}>{translateUi("重试", "Retry")}</Button></> : translateUi("正在读取位置设置…", "Loading location settings…")}</p>}
    {(busy || message) && (
      <p className={`pb-2 text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`} role={failed ? 'alert' : 'status'}>
        {busy ? translateUi("正在保存位置设置…", "Saving location settings…") : message}
      </p>
    )}
    <details className="settings-row-divider group pt-1">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <span className="inline-flex items-center gap-1.5">
          <Info className="size-3.5 shrink-0" aria-hidden="true" />
          {translateUi("位置隐私与数据使用", "Location privacy & data use")}
        </span>
        <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="space-y-1 pb-1 text-xs leading-5 text-muted-foreground">
        <p>{translateUi("设置保存在服务器，仅适用于此账号在本设备上的使用。设备定位仅在点击时请求，浏览器最多保留五分钟内的大致坐标。", "Settings are stored on the server for this account on this device. Device location is requested only when clicked. Approximate coordinates are retained in the browser for up to five minutes.")}</p>
        <p>{translateUi("大致位置根据网络 IP 估算城市，代理或 VPN 可能造成偏差。查询天气时会向 Open-Meteo 提交城市名或大致坐标。", "Approximate location estimates your city from your IP address and may be affected by proxies or VPNs. Weather queries send the city name or approximate coordinates to Open-Meteo.")}</p>
      </div>
    </details>
  </SettingsSection>;
}

export function LocationControls({ sessionId, purpose, onForecast, onBusyChange, onDone }: {
  sessionId: string;
  purpose: 'weather' | 'location';
  onForecast: (snapshot: Record<string, unknown>) => void;
  onBusyChange?: (busy: boolean) => void;
  onDone?: () => void;
}) {
  useUiLocale();
  const { scope, preferences: prefs, save, error, reload } = useLocationPreferences();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [selectingCity, setSelectingCity] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), [scope, sessionId]);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  if (!scope) return null;
  async function run(mode: 'device' | 'manual' | 'current', manual?: CitySelection) {
    if (active.current && !active.current.signal.aborted) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const isActive = () => !signal.aborted && scope === locationScope();
    setBusy(true);
    setFailed(false);
    setMessage('');
    let fallback = '';
    try {
      if (mode === 'device') {
        if (!prefs?.allow_device) return;
        try {
          await requestDeviceLocation(scope, signal);
        } catch (error) {
          const reason = error instanceof Error ? error.message : translateUi("暂时无法使用设备定位。", "Device location is unavailable.");
          if (purpose !== 'weather' || (!prefs.allow_ip && !prefs.manual)) throw error;
          fallback = reason;
        }
      }
      if (!isActive()) return;
      const payload = clientLocation();
      if (!payload) return;
      let weatherUpdated = false;
      if (purpose === 'weather') {
        const snapshot = await apiClient.post<Record<string, unknown>, ClientLocation & { manual?: CitySelection; prefer_device?: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/location/weather`,
          mode === 'manual' ? { client_id: payload.client_id, manual } : { ...payload, prefer_device: mode === 'device' && !fallback }, { signal });
        if (!isActive()) return;
        onForecast(snapshot);
        weatherUpdated = true;
      }
      if (mode === 'manual' && manual) {
        try {
          await save({ manual }, signal);
        } catch (error) {
          if (!weatherUpdated) throw error;
          if (!isActive()) return;
          setSelectingCity(false);
          setFailed(true);
          setMessage(`天气已更新，但默认城市保存失败：${error instanceof Error ? error.message : translateUi("请重试。", "Please retry.")}`);
          return;
        }
      }
      if (!isActive()) return;
      setSelectingCity(false);
      setMessage(fallback ? `${fallback} 已使用备用位置查询。` : purpose === 'weather' ? translateUi("天气已更新。", "Weather updated.") : mode === 'device' && prefs?.manual ? translateUi("已取得设备位置。后续提问仍会优先使用默认城市，可在设置中切换为自动识别。", "Device location received. Future questions still use the default city unless you switch to automatic detection in settings.") : translateUi("位置已更新，可以继续提问。", "Location updated. You can continue asking questions."));
      if (!fallback && purpose === 'weather') onDone?.();
    } catch (error) {
      if (isActive()) {
        setFailed(true);
        const detail = error instanceof Error ? error.message : translateUi("暂时无法取得位置，请重试。", "Unable to get your location. Please retry.");
        setMessage(fallback ? `${fallback}（备用位置不可用：${detail}）` : detail);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!signal.aborted) setBusy(false);
      }
    }
  }
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <div className="flex flex-wrap gap-2">
      {prefs?.allow_device && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run('device')}><MapPin aria-hidden="true" />{translateUi("使用设备定位", "Use device location")}</Button>}
      <Button type="button" size="sm" variant="outline" disabled={busy} aria-expanded={selectingCity} onClick={() => setSelectingCity(value => !value)}>{translateUi("手动选择城市", "Choose city manually")}</Button>
      {purpose === 'weather' && (prefs?.manual || prefs?.allow_ip) && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run('current')}>{prefs.manual ? `查询${prefs.manual.city}天气` : translateUi("按大致位置查询", "Use approximate location")}</Button>}
    </div>
    {!prefs && <p className="text-xs text-muted-foreground" role={error ? 'alert' : 'status'}>{error ? <>{translateUi("无法读取位置设置。", "Unable to load location settings.")}<Button size="sm" variant="ghost" onClick={() => void reload()}>{translateUi("重试", "Retry")}</Button></> : translateUi("正在读取位置设置…", "Loading location settings…")}</p>}
    {selectingCity && <CityForm initial={prefs?.manual ?? undefined} disabled={busy} label={purpose === 'weather' ? translateUi("查询天气并设为默认", "Check weather and set as default") : translateUi("保存当前位置", "Save current location")} onSelect={manual => void run('manual', manual)} />}
    {(busy || message) && <p role={failed ? 'alert' : 'status'} className="text-xs text-muted-foreground">{busy ? (purpose === 'weather' ? translateUi("正在查询位置和天气…", "Checking location and weather…") : translateUi("正在获取位置…", "Getting location…")) : message}</p>}
  </div>;
}
