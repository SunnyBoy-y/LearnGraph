import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authStore } from '@/api/auth-store';
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value';
import { LocationSettings } from '@/features/chat/location-controls';
import { NativeWidget } from '@/features/chat/native-widget';
import '@/index.css';

const realSession = new URLSearchParams(location.search).get('session');
if (!realSession) authStore.setSession({ accessToken: 'location-qa', workspaceId: 'test-workspace', userId: 'qa-user' });
const workspaceId = authStore.getSession()?.workspaceId ?? '';
const sessionId = realSession || 'demo';
function App() {
  const [readOnly, setReadOnly] = useState(false);
  const [settings, setSettings] = useState(false);
  return <main className="mx-auto max-w-2xl space-y-4 p-3">
    <nav className="flex gap-4"><button onClick={() => setSettings(!settings)}>{settings ? '返回对话' : '打开设置'}</button><button onClick={() => setReadOnly(!readOnly)}>切换只读</button></nav>
    {settings ? <LocationSettings /> : <>
      <NativeWidget partId="request" interactive={!readOnly} data={{ widget: 'location.request', version: 1, state_mode: 'live', resource: { session_id: sessionId, purpose: 'weather' } }} />
      <NativeWidget partId="weather" interactive={!readOnly} data={{ widget: 'card.service', version: 1, state_mode: 'snapshot', resource: { session_id: sessionId }, snapshot: { kind: 'weather', location: '杭州', location_source: 'ip', current: { temperature_2m: 18, weather_code: 2 }, provider: 'Open-Meteo' } }} />
    </>}
  </main>;
}
createRoot(document.getElementById('root')!).render(<AuthContext.Provider value={{workspaceId} as AuthContextValue}><QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider></AuthContext.Provider>);
