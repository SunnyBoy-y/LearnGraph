import http from 'node:http'
import { createHash } from 'node:crypto'
const bytes = Buffer.alloc(128 * 1024)
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256
http.createServer((request, response) => {
  if (request.url !== '/file.bin') { response.writeHead(404); response.end(); return }
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length })
  response.end(bytes)
}).listen(19228, '127.0.0.1', () => console.log(JSON.stringify({ ready: true, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })))
