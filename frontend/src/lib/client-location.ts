import { authStore } from '@/api/auth-store';

const TTL_MS = 300_000;
const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export type CitySelection = { city: string; country_code?: string };
type DeviceLocation = { source: 'browser'; latitude: number; longitude: number; accuracy_meters: number; timestamp: number };
export type LocationPreferences = { allow_ip: boolean; allow_device: boolean; manual: CitySelection | null };
export type ClientLocation = { client_id: string; device?: DeviceLocation };
let device: { scope: string; location: DeviceLocation } | undefined;

function normalizedClientId(): string {
  const raw = authStore.getDeviceId();
  if (CLIENT_ID_RE.test(raw)) return raw;
  const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return sanitized || 'browser';
}

export function locationScope(): string {
  const session = authStore.getSession();
  return session?.userId && session.workspaceId ? JSON.stringify([session.workspaceId, session.userId, normalizedClientId()]) : '';
}

export function clearDeviceLocation(scope: string) {
  if (device?.scope === scope) device = undefined;
}

export function normalizeCity(city: string, country?: unknown): CitySelection | undefined {
  const name = city.trim();
  const code = typeof country === 'string' ? country.trim().toUpperCase() : '';
  return name.length >= 2 && name.length <= 120 && (!code || /^[A-Z]{2}$/.test(code)) ? { city: name, ...(code ? { country_code: code } : {}) } : undefined;
}

export function clientLocation(): ClientLocation | undefined {
  const scope = locationScope();
  if (device && (device.scope !== scope || Date.now() - device.location.timestamp >= TTL_MS)) device = undefined;
  return scope ? { client_id: normalizedClientId(), ...(device ? { device: device.location } : {}) } : undefined;
}

// Only called from a trusted, top-level UI click.
export async function requestDeviceLocation(scope: string, signal: AbortSignal): Promise<void> {
  const checkActive = () => {
    if (!scope || scope !== locationScope() || signal.aborted) throw new Error('定位请求已取消。');
  };
  checkActive();
  clearDeviceLocation(scope);
  if (window.top !== window || !window.isSecureContext || !navigator.geolocation) throw new Error('当前环境不支持设备定位，请选择城市。');
  let permission: PermissionStatus | undefined;
  try { permission = await navigator.permissions?.query({ name: 'geolocation' }); } catch { /* Some clients do not expose Permissions API. */ }
  if (permission?.state === 'denied') throw new Error('浏览器未允许定位，请检查权限或选择城市。');
  checkActive();
  const position = await new Promise<GeolocationPosition>((resolve, reject) => {
    // The Geolocation API's timeout excludes time waiting for permission.
    const timer = window.setTimeout(() => reject(new Error('定位等待超时，请重试或选择城市。')), 12_000);
    try {
      navigator.geolocation.getCurrentPosition(pos => { clearTimeout(timer); resolve(pos); }, error => {
        clearTimeout(timer);
        reject(new Error(error.code === 1 ? '浏览器未允许定位，请检查权限或选择城市。' : '暂时无法取得设备位置，请选择城市。'));
      }, { enableHighAccuracy: false, timeout: 5000, maximumAge: TTL_MS });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
  checkActive();
  const { latitude, longitude, accuracy } = position.coords;
  const age = Date.now() - position.timestamp;
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 20_100_000 || !Number.isFinite(age) || age >= TTL_MS || age < -15_000) throw new Error('设备未返回有效位置，请重试或选择城市。');
  const location: DeviceLocation = {
    source: 'browser', latitude: Math.round(latitude * 100) / 100, longitude: Math.round(longitude * 100) / 100,
    accuracy_meters: Math.max(1000, Math.round(accuracy)), timestamp: Math.trunc(position.timestamp),
  };
  device = { scope, location };
  const revoke = () => {
    if (device?.location === location) device = undefined;
  };
  const onChange = () => { if (permission?.state === 'denied') revoke(); };
  permission?.addEventListener('change', onChange);
  window.setTimeout(() => {
    permission?.removeEventListener('change', onChange);
    revoke();
  }, Math.min(TTL_MS, TTL_MS - age));
}
