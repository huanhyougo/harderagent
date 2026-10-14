import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import type { Evidence } from '@harderagent/contracts';

export function isPrivateAddress(value: string): boolean {
  return /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(value) || (isIP(value) === 4 && Number(value.split('.')[0]) >= 224) || /^(::|f[cd]|fe[89ab]|ff)/i.test(value);
}
export async function assertPublicUrl(value: string): Promise<URL> {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('资料地址只支持公共 HTTP(S) 网站');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.local') || isIP(hostname)) throw new Error('资料工具不读取本机或内部网络地址');
  const addresses = await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) throw new Error('资料地址解析到内部或不支持的网络');
  return url;
}
export async function readPublicSource(value: string, signal?: AbortSignal): Promise<Evidence> {
  let url = await assertPublicUrl(value);
  let response: Response | undefined;
  for (let redirect = 0; redirect <= 4; redirect++) {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]), headers: { 'User-Agent': 'HarderAgent/0.2 source-reader' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || redirect === 4) throw new Error('资料重定向次数超出限制');
      url = await assertPublicUrl(new URL(location, url).href);
    } else break;
  }
  if (!response?.ok) throw new Error('资料网站未返回可读取内容');
  const reader = response.body!.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    length += chunk.byteLength;
    if (length > 8_000_000) { await reader.cancel(); throw new Error('资料超过8 MB读取限制'); }
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks), hash = createHash('sha256').update(data).digest('hex');
  const pages: Evidence['pages'] = [];
  const pdf = data.subarray(0, 5).toString() === '%PDF-';
  if (pdf) {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = getDocument({ data: new Uint8Array(data), useSystemFonts: true, enableXfa: false, stopAtErrors: true });
    const document = await loading.promise;
    try {
      for (let page = 1; page <= Math.min(100, document.numPages); page++) {
        const text = await (await document.getPage(page)).getTextContent();
        pages.push({ page, text: text.items.map(item => 'str' in item ? item.str : '').join(' ').slice(0, 16000) });
      }
    } finally { await loading.destroy(); }
  } else {
    if (!response.headers.get('content-type')?.includes('text/')) throw new Error('资料仅支持 PDF 或文本网页');
    const html = data.toString('utf8');
    const text = html.replace(/<(script|style|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    pages.push({ page: 1, text: text.slice(0, 80000) });
  }
  if (!pages.some(p => p.text.trim().length > 30)) throw new Error('资料无法可靠提取文字，扫描件需要人工核对');
  return { id: randomUUID(), url: url.href, title: url.pathname.split('/').at(-1) || url.hostname, sha256: hash, kind: pdf ? 'pdf' : 'html', fetchedAt: new Date().toISOString(), pages };
}
