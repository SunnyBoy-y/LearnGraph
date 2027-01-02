import {describe,expect,it,vi} from 'vitest';
import {PDF_PREFIX_LIMIT, readByteRange} from './byte-range';
describe('Byte-range failures',()=>{
  it('only accepts a larger bounded range with an explicit budget', async () => {
    const size = 2 * 1024 * 1024;
    const response = (length: number) => new Response(new Uint8Array(length), {
      status: 206, headers: { 'Content-Range': `bytes 0-${length - 1}/${length}` },
    });
    await expect(readByteRange(response(size), 0, size)).rejects.toThrow('分段数据');
    expect((await readByteRange(response(size), 0, PDF_PREFIX_LIMIT, PDF_PREFIX_LIMIT)).size).toBe(size);
    const tooLarge = PDF_PREFIX_LIMIT + 1;
    await expect(readByteRange(response(tooLarge), 0, tooLarge, tooLarge)).rejects.toThrow('分段数据');
  });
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
