export function splitWhatsAppText(text: string, limit = 3500): string[] {
  const chunkLimit = Math.max(1, Math.floor(limit));
  if (text.length <= chunkLimit) {
    return [text];
  }
  // Closing and reopening a code fence needs at least enough room for both
  // markers and one content character. Preserve the old hard-split behaviour
  // for pathological limits where a valid fenced chunk is impossible.
  if (chunkLimit < 9) {
    return Array.from({ length: Math.ceil(text.length / chunkLimit) }, (_value, index) =>
      text.slice(index * chunkLimit, (index + 1) * chunkLimit));
  }

  const fenceStates = codeFenceStates(text);
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const openFence = fenceStates[offset] ?? null;
    const preferredPrefix = openFence === null ? '' : `\`\`\`${openFence}\n`;
    const prefix = preferredPrefix.length <= chunkLimit - 5
      ? preferredPrefix
      : openFence === null ? '' : '```\n';
    let maximumEnd = Math.min(text.length, offset + Math.max(1, chunkLimit - prefix.length));
    let end = preferredSplit(text, offset, maximumEnd);
    let suffix = '';

    while (end > offset) {
      const content = text.slice(offset, end);
      const fenceAfterChunk = fenceStates[end] ?? null;
      suffix = end < text.length && fenceAfterChunk !== null
        ? content.endsWith('\n') ? '```' : '\n```'
        : '';
      const overflow = prefix.length + content.length + suffix.length - chunkLimit;
      if (overflow <= 0) break;
      maximumEnd = Math.max(offset + 1, end - overflow);
      const adjusted = preferredSplit(text, offset, maximumEnd);
      end = adjusted < end ? adjusted : end - 1;
    }

    // The loop always makes progress, including for a very long unbroken line.
    if (end <= offset) end = Math.min(text.length, offset + 1);
    const content = text.slice(offset, end);
    const fenceAfterChunk = fenceStates[end] ?? null;
    suffix = end < text.length && fenceAfterChunk !== null
      ? content.endsWith('\n') ? '```' : '\n```'
      : '';
    chunks.push(`${prefix}${content}${suffix}`);
    offset = end;
  }
  return chunks;
}

function preferredSplit(text: string, start: number, maximumEnd: number): number {
  if (maximumEnd >= text.length) return text.length;
  const minimum = start + Math.floor((maximumEnd - start) * 0.6);
  const newline = text.lastIndexOf('\n', maximumEnd - 1);
  if (newline >= minimum) return newline + 1;
  const space = text.lastIndexOf(' ', maximumEnd - 1);
  if (space >= minimum) return space + 1;
  return maximumEnd;
}

function codeFenceStates(text: string): Array<string | null> {
  const states = new Array<string | null>(text.length + 1).fill(null);
  let openFence: string | null = null;
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline + 1;
    for (let index = start; index < end; index += 1) states[index] = openFence;
    const line = text.slice(start, newline < 0 ? text.length : newline).replace(/\r$/, '');
    if (openFence === null) {
      const opening = line.match(/^\s*```([\w+.-]*)\s*$/);
      if (opening) openFence = opening[1] ?? '';
    } else if (/^\s*```\s*$/.test(line)) {
      openFence = null;
    }
    states[end] = openFence;
    start = end;
  }
  return states;
}

export function suggestCommand(input: string, validCommands: readonly string[]): string | null {
  const requested = input.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (!requested?.startsWith('/') || requested.length > 64) return null;
  const candidates = validCommands
    .filter((command) => /^\/[a-z][\w-]*$/i.test(command))
    .filter((command, index, commands) =>
      commands.findIndex((candidate) => candidate.toLowerCase() === command.toLowerCase()) === index);
  if (candidates.some((command) => command.toLowerCase() === requested)) return null;

  const ranked = candidates.map((command) => ({ command, distance: editDistance(requested, command.toLowerCase()) }))
    .sort((left, right) => left.distance - right.distance || left.command.localeCompare(right.command));
  const best = ranked[0];
  if (!best || ranked[1]?.distance === best.distance) return null;
  const length = Math.max(requested.length, best.command.length) - 1;
  const threshold = length <= 4 ? 1 : length <= 8 ? 2 : 3;
  return best.distance <= threshold && best.distance / Math.max(1, length) <= 0.34 ? best.command : null;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_value, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length] ?? right.length;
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
