import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthContextValue } from './src/features/auth/auth-context-value';
import { authStore } from './src/api/auth-store';
import { VoiceTTSSettingsPanel } from './src/features/settings/voice-tts-settings-panel';
import './src/index.css';

const workspaceId = 'voice-tts-browser-qa';
authStore.setSession({ workspaceId, userId: 'qa', accessToken: 'fixture-token' });
createRoot(document.getElementById('root')!).render(
  <AuthContext.Provider value={{ workspaceId, userId: 'qa' } as AuthContextValue}>
    <QueryClientProvider client={new QueryClient()}><main className="mx-auto max-w-2xl p-4"><VoiceTTSSettingsPanel /></main></QueryClientProvider>
  </AuthContext.Provider>,
);
