import { describe, expect, it } from 'vitest';
import { answerIdentifiesRequestedUrl, isUrlFactCheck, markdownToWhatsApp, referencesRecentImage, researchPdfRequest, safeConversationName, splitWhatsAppText, suggestCommand } from './text.js';

describe('splitWhatsAppText', () => {
  it('keeps every chunk within the requested size and preserves text', () => {
    const chunks = splitWhatsAppText('one two three four five six', 10);
    expect(chunks.every((chunk) => chunk.length <= 10)).toBe(true);
    expect(chunks.join('')).toBe('one two three four five six');
  });

  it('closes and reopens fenced code blocks across chunks without losing code', () => {
    const text = 'Before\n```ts\nconst alpha = 123456789;\nconst beta = 987654321;\nconst total = alpha + beta;\n```\nAfter';
    const chunks = splitWhatsAppText(text, 70);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 70)).toBe(true);
    expect(chunks.every((chunk) => (chunk.match(/^```/gm) ?? []).length % 2 === 0)).toBe(true);
    expect(reassembleFencedChunks(chunks)).toBe(text);
  });
});

describe('suggestCommand', () => {
  const commands = ['/help', '/status', '/models', '/switch', '/chat', '/jobs', '/stop'];

  it('suggests a unique nearby command while preserving its canonical spelling', () => {
    expect(suggestCommand('/stats', commands)).toBe('/status');
    expect(suggestCommand('/swich 2', commands)).toBe('/switch');
  });

  it('does not suggest exact, unrelated, ambiguous, or non-command input', () => {
    expect(suggestCommand('/status', commands)).toBeNull();
    expect(suggestCommand('/something-else', commands)).toBeNull();
    expect(suggestCommand('/car', ['/cat', '/can'])).toBeNull();
    expect(suggestCommand('status', commands)).toBeNull();
  });
});

function reassembleFencedChunks(chunks: string[]): string {
  return chunks.slice(1).reduce((joined, chunk) => {
    if (joined.endsWith('```') && /^```[\w+.-]*\n/.test(chunk)) {
      return joined.slice(0, -3) + chunk.replace(/^```[\w+.-]*\n/, '');
    }
    return joined + chunk;
  }, chunks[0] ?? '');
}

describe('markdownToWhatsApp', () => {
  it('converts headings, bold, bullets, links, and strike syntax', () => {
    expect(markdownToWhatsApp('### 1. **Title**\n- **Item:** text\n[Docs](https://example.com)\n~~old~~')).toBe(
      '*1. Title*\n• *Item:* text\nDocs (https://example.com)\n~old~',
    );
  });

  it('does not rewrite fenced or inline code', () => {
    expect(markdownToWhatsApp('**Run:** `echo **raw**`\n```md\n### **raw**\n```')).toBe(
      '*Run:* `echo **raw**`\n```md\n### **raw**\n```',
    );
  });
});

describe('researchPdfRequest', () => {
  it('accepts the command and clear natural-language requests', () => {
    expect(researchPdfRequest('/researchpdf Ethereum scaling')).toBe('Ethereum scaling');
    expect(researchPdfRequest('Research MiCA and send the report as a PDF')).not.toBeNull();
    expect(researchPdfRequest('What does PDF mean?')).toBeNull();
  });
});

describe('referencesRecentImage', () => {
  it('reuses an image for referential follow-ups but not unrelated tasks', () => {
    expect(referencesRecentImage('Now the Amazon notification')).toBe(true);
    expect(referencesRecentImage('Extract the text from the screenshot')).toBe(true);
    expect(referencesRecentImage('Current price of BTC')).toBe(false);
    expect(referencesRecentImage('Create /root/wa-agent/hello.txt')).toBe(false);
  });
});

describe('safeConversationName', () => {
  it('accepts readable names and rejects commands', () => {
    expect(safeConversationName('project alpha')).toBe('project alpha');
    expect(safeConversationName('/reset')).toBeNull();
  });
});

describe('URL fact-check guards', () => {
  const request = 'is this true https://x.com/CryptoNobler/status/2090767125283553651';

  it('detects self-contained URL verification requests', () => {
    expect(isUrlFactCheck(request)).toBe(true);
    expect(isUrlFactCheck('Please verify the claim at https://example.com/post')).toBe(true);
    expect(isUrlFactCheck('https://example.com/post — is this legit?')).toBe(true);
    expect(isUrlFactCheck('summarize https://example.com/article')).toBe(false);
  });

  it('does not mistake coding specifications containing links for fact checks', () => {
    const specification = `Work only inside /opt/wa-ai-bot. Verify the implementation with tests.
Add URL fact-check handling and preserve unrelated work.
Documentation: https://github.com/example/project`;
    expect(isUrlFactCheck(specification)).toBe(false);
    expect(isUrlFactCheck('Implement fact-check support for https://example.com/post')).toBe(false);
  });

  it('rejects an unrelated answer and accepts one identifying the linked source', () => {
    expect(answerIdentifiesRequestedUrl(request, 'Ethereum rollups process transactions offchain.')).toBe(false);
    expect(answerIdentifiesRequestedUrl(request, 'The CryptoNobler post claims that...')).toBe(true);
    expect(answerIdentifiesRequestedUrl(request, 'I could not access the linked x.com post.')).toBe(true);
  });
});
