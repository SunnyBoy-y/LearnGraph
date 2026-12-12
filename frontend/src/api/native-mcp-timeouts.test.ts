import {afterEach,expect,it,vi} from 'vitest';
import {apiClient} from './client';
import {invokeMcpTool,NATIVE_MCP_OPERATION_TIMEOUT_MS,refreshMcpServer} from './extensions';

afterEach(()=>vi.restoreAllMocks());

it('includes preparation, consent and two native sessions without changing cloud request deadlines',async()=>{
  const post=vi.spyOn(apiClient,'post').mockResolvedValue({});
  await refreshMcpServer('native',true);
  expect(post).toHaveBeenLastCalledWith('/mcp/servers/native/refresh',undefined,{timeoutMs:NATIVE_MCP_OPERATION_TIMEOUT_MS});
  await invokeMcpTool('native','proof',{},true);
  expect(post).toHaveBeenLastCalledWith('/mcp/servers/native/invoke',{tool_name:'proof',arguments:{}},{timeoutMs:NATIVE_MCP_OPERATION_TIMEOUT_MS});
  await refreshMcpServer('cloud');
  expect(post).toHaveBeenLastCalledWith('/mcp/servers/cloud/refresh',undefined,{});
  await invokeMcpTool('cloud','proof',{});
  expect(post).toHaveBeenLastCalledWith('/mcp/servers/cloud/invoke',{tool_name:'proof',arguments:{}},{});
});
