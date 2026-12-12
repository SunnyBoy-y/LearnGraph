import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as deployment from '@/lib/deployment-profile';
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { apiClient } from "@/api/client";
import { renderWithProviders } from "@/test/render";
import type { MCPServer } from "@/types/extensions";
import { McpContentControls, McpStdioControls } from "./mcp-advanced-controls";
const server = {id:"mcp",display_name:"Notes",transport:"streamable_http",manifest_json:{requested_resources:["notes://{id}"],requested_prompts:["summary"]}} as unknown as MCPServer;
beforeEach(()=>vi.spyOn(deployment,'useDesktopDeployment').mockReturnValue({data:{native_runtime:null},isPending:false,isError:false} as ReturnType<typeof deployment.useDesktopDeployment>));
afterEach(()=>{cleanup();vi.restoreAllMocks();});
describe("MCP advanced execution",()=>{
  it("reads reviewed resources and passes template variables",async()=>{
    const post=vi.spyOn(apiClient,"post").mockResolvedValue({status:"succeeded",result:{contents:[{text:"real result"}]}});
    renderWithProviders(<McpContentControls server={server}/>);
    fireEvent.click(screen.getByText("资源与提示"));
    fireEvent.change(screen.getByLabelText("参数 / URI 模板变量（JSON）"),{target:{value:'{"id":"graph"}'}});
    fireEvent.click(screen.getByRole("button",{name:"调用"}));
    await waitFor(()=>expect(post).toHaveBeenCalledWith("/mcp/servers/mcp/resources/read",{uri:"notes://{id}",arguments:{id:"graph"}},{}));
    expect(await screen.findByText(/real result/)).toBeInTheDocument();
  });
  it("rejects invalid arguments instead of issuing a request",async()=>{
    const post=vi.spyOn(apiClient,"post");
    renderWithProviders(<McpContentControls server={server}/>);
    fireEvent.click(screen.getByText("资源与提示"));
    fireEvent.change(screen.getByLabelText("参数 / URI 模板变量（JSON）"),{target:{value:"[]"}});
    fireEvent.click(screen.getByRole("button",{name:"调用"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("JSON 对象");
    expect(post).not.toHaveBeenCalled();
  });
  it("requires explicit review and binds approval to the displayed launch hash",async()=>{
    const hash="a".repeat(64);
    const stdio={...server,transport:"stdio",runner_image_digest:"sha256:"+"b".repeat(64),launch_command:["python","/opt/main.py"],launch_spec_hash:hash};
    const post=vi.spyOn(apiClient,"post").mockResolvedValue({launch_status:"approved"});
    renderWithProviders(<McpStdioControls server={stdio} onChanged={vi.fn()}/>);
    fireEvent.click(screen.getByText("隔离启动"));
    expect(screen.getByText("审批已登记规范")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("审批已登记规范"));
    await waitFor(()=>expect(post).toHaveBeenCalledWith(`/mcp/servers/mcp/stdio-launch-spec/approve?expected_launch_spec_hash=${hash}`));
  });
  it('uses native Windows configuration without image fields and binds review to saved values',async()=>{
    vi.mocked(deployment.useDesktopDeployment).mockReturnValue({data:{native_runtime:'windows'},isPending:false,isError:false} as ReturnType<typeof deployment.useDesktopDeployment>);
    const native={...server,transport:'stdio',launch_command:['python','C:\\MCP\\server.py'],launch_spec_hash:'a'.repeat(64),
      native_launch:{runtime_mode:'windows_native',cwd:'C:\\MCP',environment_names:['API_KEY']}} as MCPServer;
    const post=vi.spyOn(apiClient,'post').mockResolvedValue({});
    renderWithProviders(<McpStdioControls server={native} onChanged={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button',{name:'本机启动'}));
    expect(screen.queryByText('镜像 SHA256')).not.toBeInTheDocument();
    expect(screen.getByText(/允许其以当前 Windows 用户运行/)).toBeInTheDocument();
    expect(screen.getByLabelText('环境变量（JSON）')).toHaveValue('');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByText('审批已登记规范')).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('工作目录'),{target:{value:'C:\\Other'}});
    expect(screen.getByText('审批已登记规范')).toBeDisabled();
    fireEvent.click(screen.getByText('登记本机规范'));
    await waitFor(()=>expect(post).toHaveBeenCalledWith('/mcp/servers/mcp/native-launch-spec',{command:native.launch_command,cwd:'C:\\Other'},{timeoutMs:90_000}));
  });
  it('keeps unreadable registered configuration distinct from an empty configuration',()=>{
    vi.mocked(deployment.useDesktopDeployment).mockReturnValue({data:{native_runtime:'windows'},isPending:false,isError:false} as ReturnType<typeof deployment.useDesktopDeployment>);
    const native={...server,transport:'stdio',launch_command:['python','C:\\MCP\\server.py'],launch_spec_hash:'a'.repeat(64),
      native_launch:{runtime_mode:'windows_native',cwd:'',environment_names:[],configuration_error:'native_file_timeout'}} as MCPServer;
    const post=vi.spyOn(apiClient,'post');
    renderWithProviders(<McpStdioControls server={native} onChanged={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button',{name:'本机启动'}));
    expect(screen.getByRole('alert')).toHaveTextContent('已登记的本机规范暂时不可读取');
    expect(screen.getByText(/已配置：/)).toHaveTextContent('暂不可读');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByText('审批已登记规范')).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
  });
  it('does not expose cloud launch controls when runtime detection fails',()=>{
    vi.mocked(deployment.useDesktopDeployment).mockReturnValue({isPending:false,isError:true,refetch:vi.fn()} as unknown as ReturnType<typeof deployment.useDesktopDeployment>);
    renderWithProviders(<McpStdioControls server={{...server,transport:'stdio'}} onChanged={vi.fn()}/>);
    expect(screen.getByText('重试运行环境检查')).toBeInTheDocument();
    expect(screen.queryByText('隔离启动')).not.toBeInTheDocument();
  });
});
