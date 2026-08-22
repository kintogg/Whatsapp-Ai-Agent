export function splitWhatsAppText(text: string, limit = 3500): string[] {
  if (text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf('\n', limit);
    if (splitAt < Math.floor(limit * 0.6)) {
      splitAt = remaining.lastIndexOf(' ', limit);
    }
    if (splitAt < Math.floor(limit * 0.6)) {
      splitAt = limit;
    }
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

export function markdownToWhatsApp(text: string): string {
  let inCodeBlock = false;
  return text.replace(/\r\n/g, '\n').split('\n').map((originalLine) => {
    const trimmed = originalLine.trimStart();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      return originalLine;
    }
    if (inCodeBlock) return originalLine;

    const heading = originalLine.match(/^(\s*)#{1,6}\s+(.+?)\s*#*$/);
    let line = heading
      ? `${heading[1]}*${heading[2]?.replace(/\*\*|__/g, '')}*`
      : originalLine
        .replace(/^(\s*)[-+]\s+/, '$1• ')
        .replace(/^(\s*)-{3,}\s*$/, '$1────────');

    const segments = line.split(/(`[^`\n]+`)/g);
    line = segments.map((segment) => {
      if (segment.startsWith('`') && segment.endsWith('`')) return segment;
      return segment
        .replace(/!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
        .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
        .replace(/__([^_\n]+)__/g, '*$1*')
        .replace(/~~([^~\n]+)~~/g, '~$1~');
    }).join('');
    return line;
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function safeConversationName(value: string): string | null {
  const name = value.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u.test(name)) {
    return null;
  }
  return name;
}

export function researchPdfRequest(value: string): string | null {
  const text = value.trim();
  const command = text.match(/^\/researchpdf(?:\s+(.+))?$/is);
  if (command) return command[1]?.trim() || '';
  const asksForPdf = /\b(send|create|make|generate|export|provide|prepare)\b[\s\S]{0,100}\bpdf\b/i.test(text) ||
    /\bpdf\b[\s\S]{0,100}\b(send|create|make|generate|export|provide|prepare)\b/i.test(text);
  const asksForResearch = /\b(research|report|paper|study|investigate|analyse|analyze|solution)\b/i.test(text);
  return asksForPdf && asksForResearch ? text : null;
}

export function referencesRecentImage(value: string): boolean {
  const text = value.trim();
  return /\b(image|photo|picture|screenshot|notification|shown|above|ocr|extract|read from it|in it)\b/i.test(text) ||
    /^(now(?:\s+the)?|next(?:\s+one)?|continue|what about|and\s+the)\b/i.test(text);
}

export function isUrlFactCheck(value: string): boolean {
  const text = value.trim();
  if (/^(?:work\s+only|implement|add|create|modify|refactor|fix|update|write|build)\b/i.test(text)) return false;
  const urls = [...text.matchAll(/https?:\/\/[^\s<>]+/gi)];
  const intents = [...text.matchAll(/\b(is this true|is that true|verify|fact[ -]?check|real or fake|legit)\b/gi)];
  return intents.some((intent) => urls.some((url) =>
    Math.abs((intent.index ?? 0) - (url.index ?? 0)) <= 240));
}

export function answerIdentifiesRequestedUrl(request: string, answer: string): boolean {
  const urls = request.match(/https?:\/\/[^\s<>]+/gi) ?? [];
  const normalizedAnswer = answer.toLowerCase();
  return urls.some((raw) => {
    try {
      const url = new URL(raw.replace(/[),.;!?]+$/, ''));
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      const pathTokens = url.pathname.split('/').filter((token) =>
        token.length >= 4 && !/^\d+$/.test(token) && token.toLowerCase() !== 'status');
      return normalizedAnswer.includes(host) || pathTokens.some((token) => normalizedAnswer.includes(token.toLowerCase()));
    } catch {
      return false;
    }
  });
}
