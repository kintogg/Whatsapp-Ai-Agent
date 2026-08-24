export interface TaskProgress {
  bind(taskId: string): Promise<void>;
  update(stage: string, detail?: string): Promise<void>;
  complete(): Promise<void>;
  fail(): Promise<void>;
  cancel(): Promise<void>;
  interrupt(): Promise<void>;
}

export function progressText(
  stage: string,
  startedAt: number,
  now = Date.now(),
  detail?: string,
  recent: string[] = [],
): string {
  const elapsed = formatElapsed(now - startedAt);
  if (stage === 'Queued' || stage === 'Starting') return `⏳ ${stage}… · ${elapsed}`;
  const current = stage === 'Thinking' ? 'Working out the next step' : stage;
  const preview = detail ? `\n${compactDetail(detail)}` : '';
  const history = recent.length > 0
    ? `\n\nRecent:\n${recent.slice(-3).map((item) => `• ${compactDetail(item)}`).join('\n')}`
    : '';
  return `🧠 Thinking… · ${elapsed}\n↳ ${current}…${preview}${history}`;
}

function compactDetail(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
    .replace(/\b([a-z]{3,32}?)(?:\1){2,}\b/gi, '$1…')
    .replace(/\b([a-z]{3,32})(?:\s+\1){2,}\b/gi, '$1…');
  return normalized.length <= 420 ? normalized : `…${normalized.slice(-419)}`;
}

export function completionText(success: boolean, startedAt: number, now = Date.now()): string {
  return `${success ? '✅ Completed' : '❌ Failed'} · ${formatElapsed(now - startedAt)}`;
}

export function stoppedText(startedAt: number, now = Date.now()): string {
  return `⛔ Stopped · ${formatElapsed(now - startedAt)}`;
}

export function interruptedText(startedAt: number, now = Date.now()): string {
  return `⚠️ Interrupted by a restart · ${formatElapsed(now - startedAt)}\nSend the request again to continue.`;
}

export function toolProgressLabel(name: string, rawArguments: string): string {
  if (name === 'search_web') return 'Researching the web';
  if (name === 'fetch_url') return 'Reading URL';
  if (name === 'get_youtube_transcript') return 'Reading the video transcript';
  if (name === 'create_pdf') return 'Creating the PDF';
  if (name === 'send_file') return 'Sending the file';
  if (name === 'schedule_reminder') return 'Scheduling the reminder';
  if (name === 'start_background_job') return 'Starting a background job';
  if (name === 'defer_bot_restart') return 'Scheduling a safe restart';
  if (name === 'read_file') return 'Reading files';
  if (name === 'write_file') return 'Editing files';
  if (name === 'list_files') return 'Inspecting the workspace';
  if (name === 'shell_command' || name === 'run_command') {
    const command = commandArgument(rawArguments);
    if (/\b(?:npm|pnpm|yarn)\s+(?:test|run\s+test)|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b/i.test(command)) return 'Running tests';
    if (/\b(?:apt|apt-get|npm|pnpm|yarn|pip|pip3)\s+(?:install|add|ci)\b/i.test(command)) return 'Installing dependencies';
    if (/\b(?:rg|grep|find|ls|tree|cat|sed|head|tail)\b/i.test(command)) return 'Inspecting files';
    return 'Running a command';
  }
  return 'Using tools';
}

export function toolProgressDetail(name: string, rawArguments: string): string | undefined {
  const args = parseArguments(rawArguments);
  if (name === 'search_web') return labeledValue('Query', args.query);
  if (name === 'fetch_url' || name === 'get_youtube_transcript') return labeledValue('URL', args.url);
  if (name === 'read_file' || name === 'write_file' || name === 'send_file' || name === 'send_media' ||
    name === 'create_pdf') return labeledValue('File', args.path ?? args.filename);
  if (name === 'shell_command' || name === 'run_command') {
    const command = typeof args.command === 'string' ? safeCommandPreview(args.command) : '';
    return command ? `Command: ${command}` : undefined;
  }
  return undefined;
}

function commandArgument(rawArguments: string): string {
  const parsed = parseArguments(rawArguments);
  return typeof parsed.command === 'string' ? parsed.command : '';
}

function parseArguments(rawArguments: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function labeledValue(label: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return `${label}: ${value.replace(/\s+/g, ' ').trim().slice(0, 260)}`;
}

function safeCommandPreview(command: string): string {
  return command.replace(/\s+/g, ' ').trim()
    .replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=([^\s]+)/gi, '$1=[hidden]')
    .replace(/(--?(?:api[-_]?key|token|password|secret|authorization))(?:=|\s+)\S+/gi, '$1 [hidden]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[hidden]@')
    .replace(/\b[A-Za-z0-9+/_=-]{48,}\b/g, '[hidden]')
    .slice(0, 260);
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m${remainingSeconds ? ` ${remainingSeconds}s` : ''}`;
}
