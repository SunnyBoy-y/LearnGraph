import {afterEach,describe,expect,it,vi} from 'vitest';
import {apiClient} from './client';
import {getNativeDirectory,openNativeDirectory} from './desktop-files';

afterEach(()=>vi.restoreAllMocks());
describe('Native file request deadlines',()=>{
  it('allows the backend reader deadline and cleanup to finish before HTTP abort',async()=>{
    const get=vi.spyOn(apiClient,'get').mockResolvedValue({});
    await getNativeDirectory('chat','inputs',false,0);
    expect(get).toHaveBeenCalledWith('/sessions/chat/files/native-directory',{
      timeoutMs:45_000,query:{path:'inputs',show_hidden:'false',offset:0},
    });
  });
  it('preserves caller cancellation and timeout overrides',async()=>{
    const signal=new AbortController().signal;
    const get=vi.spyOn(apiClient,'get').mockResolvedValue({});
    await getNativeDirectory('chat','',false,0,{signal,timeoutMs:50_000});
    expect(get).toHaveBeenCalledWith('/sessions/chat/files/native-directory',expect.objectContaining({signal,timeoutMs:50_000}));
  });
  it('also bounds directory validation before Explorer opens',async()=>{
    const post=vi.spyOn(apiClient,'post').mockResolvedValue({opened:true});
    await openNativeDirectory('chat','inputs');
    expect(post).toHaveBeenCalledWith('/sessions/chat/files/native-directory/open',{path:'inputs'},{timeoutMs:45_000});
  });
});
