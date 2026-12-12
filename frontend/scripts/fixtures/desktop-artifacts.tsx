import React from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {MemoryRouter} from 'react-router-dom';
import {SandboxFileArtifact} from '@/components/chat/sandbox-file-artifact';
import '@/index.css';

const params=new URLSearchParams(location.search);
if(params.has('dark')) document.documentElement.classList.add('dark');
const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
const native=!params.has('web');
const phase=params.get('phase');
const data={kind:'file',title:'本周学习进展与下周复习安排',filename:'weekly-study-report.txt',
  path:'exports/weekly-study-report.txt',file_id:'native-preview-file',mime_type:'text/plain',size_bytes:54,
  sha256:'ab'.repeat(32),...(native?{runtime_mode:'windows_native',immutable_snapshot:!phase,...(phase?{phase,file_id:undefined}:{})}:{})};
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><MemoryRouter>
  <main className="min-h-screen bg-background p-4 text-foreground sm:p-8"><div className="mx-auto max-w-3xl space-y-5">
    <h1 className="text-lg font-semibold">会话文件</h1><SandboxFileArtifact data={data}/>
  </div></main>
</MemoryRouter></QueryClientProvider>);
