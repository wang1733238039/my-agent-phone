import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { assertPrivateFileAsync } from './desktop-platform.js';

/** Authentication stays local; a token is never placed in a URL or returned to a client. */
export async function sharedWebSocket(url: URL, tokenFile?: string): Promise<WebSocket> {
  if (
    url.protocol !== 'ws:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Shared service authentication requires an explicit loopback endpoint');
  if (!tokenFile) return new WebSocket(url);
  if (!isAbsolute(tokenFile)) throw new Error('Absolute shared service token file required');
  await assertPrivateFileAsync(tokenFile);
  const expected = await lstat(tokenFile);
  const file = await open(tokenFile, 'r');
  let token: string;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino ||
      stat.size < 32 ||
      stat.size > 256 ||
      (process.platform !== 'win32' && stat.mode & 0o077)
    )
      throw new Error('Invalid shared service token file');
    const bytes = Buffer.alloc(257);
    const read = await file.read(bytes);
    if (read.bytesRead > 256) throw new Error('Invalid shared service token file');
    token = bytes.subarray(0, read.bytesRead).toString('utf8').trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('Invalid shared service token');
    const current = await lstat(tokenFile);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino)
      throw new Error('Shared service token identity changed');
  } finally {
    await file.close();
  }
  return new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
}
