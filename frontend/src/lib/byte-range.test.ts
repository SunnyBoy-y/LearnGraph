import {describe,expect,it,vi} from 'vitest';
import {readByteRange} from './byte-range';
describe('Byte-range failures',()=>{
  it.each([409,412])('reports version changes for HTTP %s before buffering',async status=>{
    const cancel=vi.fn();
    const response={status,body:{cancel}} as unknown as Response;
    await expect(readByteRange(response,0,1)).rejects.toThrow('文件内容已变化');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('reports native timeouts without claiming the service must be updated',async()=>{
    const response={status:504,body:{cancel:vi.fn()}} as unknown as Response;
    await expect(readByteRange(response,0,1)).rejects.toThrow('文件读取超时');
  });
});
