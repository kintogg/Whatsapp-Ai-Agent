import dns from 'node:dns/promises';
import net from 'node:net';
import { load } from 'cheerio';
import type { ResearchSource } from './types.js';

const SEARCH_URL = 'https://html.duckduckgo.com/html/';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36';

export class WebResearchService {
  constructor(private readonly maxSources = 6, private readonly fetchTimeoutMs = 15_000) {}

  async research(query: string, signal?: AbortSignal): Promise<ResearchSource[]> {
    const response = await fetch(`${SEARCH_URL}?q=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': USER_AGENT }, signal: combinedSignal(signal, this.fetchTimeoutMs),
    });
    if (!response.ok) throw new Error(`Search failed with HTTP ${response.status}`);
    const $ = load(await readLimitedText(response, 500_000));
    const results: Array<{ title: string; url: string }> = [];
    $('.result__a').each((_index, element) => {
      const href = $(element).attr('href');
      if (!href || results.length >= this.maxSources * 2) return;
      try {
        const redirect = new URL(href, SEARCH_URL);
        const url = redirect.searchParams.get('uddg') ?? redirect.href;
        if (!results.some((item) => item.url === url)) results.push({ title: cleanText($(element).text()), url });
      } catch { /* Ignore malformed search results. */ }
    });
    const sources: ResearchSource[] = [];
    for (const result of results) {
      if (sources.length >= this.maxSources) break;
      try {
        const source = await this.fetchSource(result, signal);
        if (source) sources.push(source);
      } catch { /* One inaccessible result must not fail the research job. */ }
    }
    if (sources.length === 0) throw new Error('Search returned no readable sources');
    return sources;
  }

  public async fetchSource(result: { title: string; url: string }, signal?: AbortSignal): Promise<ResearchSource | null> {
    let current = new URL(result.url);
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      await assertPublicUrl(current);
      const response = await fetch(current, {
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,text/plain' },
        redirect: 'manual', signal: combinedSignal(signal, this.fetchTimeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) return null;
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) return null;
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (!contentType.includes('text/html') && !contentType.includes('text/plain')) return null;
      const $ = load(await readLimitedText(response, 1_500_000));
      $('script,style,noscript,svg,nav,footer,header,form,aside').remove();
      const pageTitle = cleanText($('title').first().text()) || result.title;
      const primary = $('article').first().text() || $('main').first().text() || $('body').text();
      const excerpt = cleanText(primary).slice(0, 12_000);
      return excerpt.length >= 200 ? { title: pageTitle, url: current.href, excerpt } : null;
    }
    return null;
  }
}

function combinedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported URL protocol');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) throw new Error('Local URL blocked');
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error('Non-public URL blocked');
}

function isPublicAddress(address: string): boolean {
  if (address === '::1' || address === '::' || /^(fc|fd|fe8|fe9|fea|feb)/i.test(address)) return false;
  const value = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1] ?? address;
  if (!net.isIPv4(value)) return true;
  const [a = 0, b = 0] = value.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let output = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); break; }
    output += decoder.decode(value, { stream: true });
  }
  return output + decoder.decode();
}

function cleanText(value: string): string { return value.replace(/\s+/g, ' ').trim(); }
