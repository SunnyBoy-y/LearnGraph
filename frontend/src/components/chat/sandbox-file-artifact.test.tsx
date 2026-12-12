import {afterEach,describe,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,screen,waitFor} from '@testing-library/react';
import {fileStreamUrl} from '@/api/files';
import {renderWithProviders} from '@/test/render';
import {SandboxFileArtifact} from './sandbox-file-artifact';

vi.mock('@/api/files',()=>({fileStreamUrl:vi.fn()}));
vi.mock('@/lib/native-download',()=>({downloadViaNative:()=>false,toAbsoluteApiUrl:(v:string)=>v}));
vi.mock('@/components/resources/file-preview-content',()=>({FilePreviewContent:({filename}:{filename:string})=><div data-testid="file-preview">{filename}</div>}));
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.mocked(fileStreamUrl).mockReset();});
const data={kind:'file',title:'季度报告',path:'exports/report.txt',filename:'report.txt',mime_type:'text/plain',
  file_id:'snapshot-file',size_bytes:10,runtime_mode:'windows_native',immutable_snapshot:true,sha256:'a'.repeat(64)};

describe('Native file snapshots',()=>{
  it('distinguishes local snapshots from sandbox artifacts and previews the saved file',()=>{
    renderWithProviders(<SandboxFileArtifact data={data}/>);
    expect(screen.getByText('本机文件')).toBeInTheDocument();
    expect(screen.queryByText('沙箱产物')).not.toBeInTheDocument();
    expect(screen.getByText('文件快照')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:/预览 季度报告/}));
    expect(screen.getByText(/发布时的文件快照/)).toBeInTheDocument();
    expect(screen.getByTestId('file-preview')).toHaveTextContent('exports/report.txt');
  });
  it('keeps the source extension when a local file has a human display title',async()=>{
    vi.mocked(fileStreamUrl).mockResolvedValue('blob:synthetic-snapshot');
    const names:string[]=[];
    vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){names.push(this.download);});
    renderWithProviders(<SandboxFileArtifact data={data}/>);
    fireEvent.click(screen.getByRole('button',{name:/下载 季度报告/}));
    await waitFor(()=>expect(names).toEqual(['report.txt']));
  });
  it('reports download failure and allows retry without an unhandled rejection',async()=>{
    vi.mocked(fileStreamUrl).mockRejectedValueOnce(new Error('synthetic error'));
    renderWithProviders(<SandboxFileArtifact data={data}/>);
    const download=screen.getByRole('button',{name:/下载 季度报告/});
    fireEvent.click(download);
    expect(await screen.findByRole('alert')).toHaveTextContent('下载失败');
    expect(download).not.toBeDisabled();
    vi.mocked(fileStreamUrl).mockResolvedValue('blob:synthetic-snapshot');
    vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
    fireEvent.click(download);
    await waitFor(()=>expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
  it('preserves the cloud artifact identity',()=>{
    renderWithProviders(<SandboxFileArtifact data={{...data,runtime_mode:undefined,immutable_snapshot:undefined}}/>);
    expect(screen.getByText('沙箱产物')).toBeInTheDocument();
    expect(screen.queryByText('本机文件')).not.toBeInTheDocument();
    expect(screen.queryByText('文件快照')).not.toBeInTheDocument();
  });
  it('shows real pending and failed native publication states without enabling stale downloads',()=>{
    const {rerender}=renderWithProviders(<SandboxFileArtifact data={{...data,phase:'publishing',immutable_snapshot:false}}/>);
    expect(screen.getByRole('status')).toHaveTextContent('正在读取并保存');
    expect(screen.getByRole('button',{name:/下载/})).toBeDisabled();
    expect(screen.queryByRole('button',{name:/预览/})).not.toBeInTheDocument();
    rerender(<SandboxFileArtifact data={{...data,phase:'failed',immutable_snapshot:false}}/>);
    expect(screen.getByRole('alert')).toHaveTextContent('文件快照未保存');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button',{name:/下载/})).toBeDisabled();
  });
});
