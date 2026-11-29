import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authStore } from './src/api/auth-store';
import { AuthContext, type AuthContextValue } from './src/features/auth/auth-context-value';
import { NativeWidget } from './src/features/chat/native-widget';
import './src/index.css';

const workspaceId = 'interactive-card-qa';
authStore.setSession({ workspaceId, userId: 'qa', accessToken: 'fake' });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const cards = [
  { id: 'form', state_mode: 'live', resource: { kind: 'form', title: '学习计划', fields: [
    { key: 'topic', kind: 'text', label: '主题', default: '数学', required: true },
    { key: 'hours', kind: 'number', label: '时长', minimum: 1, maximum: 5, default: 2 },
    { key: 'remind', kind: 'switch', label: '启用提醒', default: false },
  ] } },
  { id: 'review', state_mode: 'live', resource: { kind: 'review', title: '审核计划', description: '检查计划内容。' } },
  { id: 'progress', state_mode: 'live', resource: { kind: 'progress', title: '执行进度' } },
  { id: 'service', state_mode: 'snapshot', snapshot: { kind: 'weather', location: '北京', provider: 'Open-Meteo', current: { temperature_2m: 13, weather_code: 0 }, current_units: { temperature_2m: '°C' }, daily: { time: ['2026-11-28'], weather_code: [0], temperature_2m_min: [6], temperature_2m_max: [15] } } },
  { id: 'media', state_mode: 'snapshot', resource: { kind: 'media', title: '音视频讲义', items: [{ file_id: 'image', kind: 'image' }, { file_id: 'audio', kind: 'audio' }, { file_id: 'video', kind: 'video' }] } },
];
function Demo() {
  const [readOnly, setReadOnly] = useState(false);
  return <main className="mx-auto max-w-2xl space-y-3 p-4"><button type="button" onClick={() => setReadOnly(v => !v)}>切换只读</button>{cards.map(({id, ...data}) => <NativeWidget key={id} partId={id} interactive={!readOnly} data={{...data, widget: `card.${id}`, version: 1}} />)}<NativeWidget interactive={!readOnly} data={{widget: 'connector.manager', version: 1, state_mode: 'snapshot', snapshot: {available: true, feishu: {connection_status: 'connected'}}}} /></main>;
}
createRoot(document.getElementById('root')!).render(<AuthContext.Provider value={{workspaceId} as AuthContextValue}><QueryClientProvider client={client}><Demo /></QueryClientProvider></AuthContext.Provider>);
