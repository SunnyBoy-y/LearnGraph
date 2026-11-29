import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { authStore } from '@/api/auth-store';
import { apiClient } from '@/api/client';
import { renderWithProviders } from '@/test/render';
import { LocationSettings } from './location-controls';

describe('LocationSettings', () => {
  let prefs: { allow_ip: boolean; allow_device: boolean; manual: { city: string; country_code?: string } | null };
  let revision: number;
  const geoSpy = vi.fn();

  beforeEach(() => {
    prefs = { allow_ip: true, allow_device: false, manual: null };
    revision = 1;
    geoSpy.mockReset();
    if (!Element.prototype.hasPointerCapture) {
      Element.prototype.hasPointerCapture = () => false;
    }
    if (!Element.prototype.releasePointerCapture) {
      Element.prototype.releasePointerCapture = () => {};
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition: geoSpy },
    });
    authStore.setSession({
      accessToken: 'test-token',
      workspaceId: 'ws-1',
      userId: 'user-1',
    });
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path.startsWith('/user-preferences/location/')) {
        return { value: prefs, revision };
      }
      if (path.startsWith('/location/cities')) {
        return {
          items: [
            { city: '杭州', country_code: 'CN', country: '中国', admin1: '浙江省' },
            { city: '杭州湾新区', country_code: 'CN', country: '中国', admin1: '浙江省' },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    vi.spyOn(apiClient, 'patch').mockImplementation(async (_path: string, body: unknown) => {
      prefs = { ...prefs, ...(body as Partial<typeof prefs>) };
      revision += 1;
      return { value: prefs, revision };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authStore.clear();
  });

  it('renders flat settings rows with switches, hides city input in auto mode, and collapses privacy policy', async () => {
    renderWithProviders(<LocationSettings />);
    const region = await screen.findByRole('region', { name: '位置服务' });
    expect(region.className).not.toContain('surface');
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);

    const ipSwitch = await screen.findByRole('switch', { name: '大致位置' });
    const deviceSwitch = screen.getByRole('switch', { name: '设备定位' });
    expect(ipSwitch).toHaveAttribute('aria-checked', 'true');
    expect(deviceSwitch).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('combobox', { name: '搜索城市' })).not.toBeInTheDocument();

    const privacySummary = screen.getByText('位置隐私与数据使用');
    expect(privacySummary.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(/Open-Meteo/)).toBeInTheDocument();
  });

  it('saves switch changes immediately without triggering geolocation and rolls back on failure', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LocationSettings />);
    const deviceSwitch = await screen.findByRole('switch', { name: '设备定位' });

    await user.click(deviceSwitch);
    await waitFor(() => expect(deviceSwitch).toHaveAttribute('aria-checked', 'true'));
    expect(geoSpy).not.toHaveBeenCalled();
    expect(apiClient.patch).toHaveBeenCalledWith(
      expect.stringContaining('/user-preferences/location/'),
      { allow_device: true },
      expect.any(Object),
    );

    vi.mocked(apiClient.patch).mockRejectedValueOnce(new Error('服务暂时不可用'));
    const ipSwitch = screen.getByRole('switch', { name: '大致位置' });
    await user.click(ipSwitch);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('服务暂时不可用'));
    expect(ipSwitch).toHaveAttribute('aria-checked', 'true');
  });

  it('searches cities in manual mode, auto-populates country_code on selection, and clears on auto mode', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LocationSettings />);
    const modeTrigger = await screen.findByRole('combobox', { name: '默认位置' });

    await user.click(modeTrigger);
    await user.click(await screen.findByRole('option', { name: '指定城市' }));

    const searchInput = await screen.findByRole('combobox', { name: '搜索城市' });
    expect(apiClient.patch).not.toHaveBeenCalled();

    await user.type(searchInput, '杭州');
    const option = await screen.findByRole('option', { name: /^杭州\s*浙江省 · 中国\s*CN$/ });
    await user.click(option);

    await waitFor(() => {
      expect(apiClient.patch).toHaveBeenCalledWith(
        expect.stringContaining('/user-preferences/location/'),
        { manual: { city: '杭州', country_code: 'CN' } },
        expect.any(Object),
      );
    });
    expect(await screen.findByText('当前默认城市：杭州 · CN')).toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: '默认位置' }));
    await user.click(await screen.findByRole('option', { name: '自动识别' }));

    await waitFor(() => {
      expect(apiClient.patch).toHaveBeenLastCalledWith(
        expect.stringContaining('/user-preferences/location/'),
        { manual: null },
        expect.any(Object),
      );
    });
    expect(screen.queryByRole('combobox', { name: '搜索城市' })).not.toBeInTheDocument();
  });
});
