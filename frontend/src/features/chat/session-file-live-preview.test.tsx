import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {cleanup,screen,waitFor} from '@testing-library/react';
import {downloadFile,fileStreamUrl,readWorkspaceFile,workspaceFileStream} from '@/api/files';
import {renderWithProviders} from '@/test/render';
import type {SessionFile} from '@/types/files';
import {SessionFilePreview,downloadSessionFile} from './session-file-preview';

vi.mock('@/api/files',()=>({downloadFile:vi.fn(),fileStreamUrl:vi.fn(),readWorkspaceFile:vi.fn(),workspaceFileStream:vi.fn(),
  listSessionArchive:vi.fn(),readSessionArchiveEntry:vi.fn()}));
vi.mock('@/components/resources/file-preview-content',()=>({FilePreviewContent:({url,fileId,fileSize,filename}:{url?:string;fileId?:string;fileSize?:number;filename:string})=>
  <div data-testid="live-content" data-url={url} data-file-id={fileId} data-size={fileSize}>{filename}</div>}));
const native={file_id:null,filename:'large.pdf',path:'docs/large.pdf',mime_type:'application/pdf',size_bytes:32*1024*1024,
  origin:'agent_workspace_file',source:'desktop_project',relation:null,message_id:null,is_image:false,storage_status:'stored',
  prompt_summary:null,created_at:null} as SessionFile;
beforeEach(()=>{
  vi.mocked(workspaceFileStream).mockResolvedValue({url:'http://127.0.0.1/native?ticket=opaque-one',size:native.size_bytes,revision:'one'});
  vi.mocked(readWorkspaceFile).mockResolvedValue(new Blob(['cloud bytes']));
});
afterEach(()=>{cleanup();vi.clearAllMocks();vi.restoreAllMocks();});

describe('Live native path preview',()=>{
  it('uses a scoped range/media URL rather than buffering a large native file',async()=>{
    renderWithProviders(<SessionFilePreview workspaceId="ws" sessionId="chat" file={native}/>);
    const preview=await screen.findByTestId('live-content');
    expect(preview).toHaveAttribute('data-url','http://127.0.0.1/native?ticket=opaque-one');
    expect(preview).toHaveAttribute('data-size',String(native.size_bytes));
    expect(readWorkspaceFile).not.toHaveBeenCalled();expect(downloadFile).not.toHaveBeenCalled();
  });
  it('renews the live version on explicit file-preview refresh even if size is unchanged',async()=>{
    const {queryClient}=renderWithProviders(<SessionFilePreview workspaceId="ws" sessionId="chat" file={native}/>);
    await screen.findByTestId('live-content');
    vi.mocked(workspaceFileStream).mockResolvedValue({url:'http://127.0.0.1/native?ticket=opaque-two',size:native.size_bytes,revision:'two'});
    await queryClient.invalidateQueries({queryKey:['workspaces','ws','sessions','chat','file-preview']});
    await waitFor(()=>expect(screen.getByTestId('live-content')).toHaveAttribute('data-url','http://127.0.0.1/native?ticket=opaque-two'));
  });
  it('keeps ordinary cloud path behavior unchanged',async()=>{
    renderWithProviders(<SessionFilePreview workspaceId="ws" sessionId="chat" file={{...native,source:'session_workspace',size_bytes:100}}/>);
    await screen.findByTestId('live-content');
    expect(readWorkspaceFile).toHaveBeenCalled();expect(workspaceFileStream).not.toHaveBeenCalled();
  });
  it('continues to preview immutable file IDs through their original endpoint',async()=>{
    renderWithProviders(<SessionFilePreview workspaceId="ws" sessionId="chat" file={{...native,file_id:'saved-snapshot'}}/>);
    expect(await screen.findByTestId('live-content')).toHaveAttribute('data-file-id','saved-snapshot');
    expect(workspaceFileStream).not.toHaveBeenCalled();
  });
  it('downloads live native files by URL without a giant JavaScript Blob',async()=>{
    const clicks:{href:string;name:string}[]=[];
    vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){clicks.push({href:this.href,name:this.download});});
    await downloadSessionFile('chat',native);
    expect(clicks).toEqual([{href:'http://127.0.0.1/native?ticket=opaque-one',name:'large.pdf'}]);
    expect(readWorkspaceFile).not.toHaveBeenCalled();expect(fileStreamUrl).not.toHaveBeenCalled();
  });
});
