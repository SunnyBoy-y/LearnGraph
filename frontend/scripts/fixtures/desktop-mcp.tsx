import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { McpStdioControls } from '@/features/settings/mcp-advanced-controls';
import type { MCPServer } from '@/types/extensions';
import '@/index.css';

const params = new URLSearchParams(location.search);
if (params.has('dark')) document.documentElement.classList.add('dark');
const server = { id:'preview-mcp', display_name:'Local Notes', transport:'stdio',
  launch_command:['python','C:\\MCP\\notes\\server.py'], launch_status:'unapproved',
  runner_image_digest:null, launch_spec_hash:'a'.repeat(64),
  native_launch:{runtime_mode:'windows_native',cwd:'C:\\MCP\\notes',environment_names:['NOTES_API_KEY']},
} as MCPServer;
const queryClient=new QueryClient({defaultOptions:{queries:{retry:false}}});
queryClient.setQueryData(['deployment-profile'], {deployment_profile:'personal_desktop',native_runtime:params.has('web')?null:'windows'});
function Preview() {
  return <main className="min-h-screen bg-background p-8 text-foreground"><h1 className="mb-6 text-xl font-semibold">MCP</h1>
    <section className="flex items-center justify-between border-b py-4"><span>Local Notes</span><McpStdioControls server={server} onChanged={()=>undefined}/></section>
  </main>;
}
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={queryClient}><Preview/></QueryClientProvider>);
