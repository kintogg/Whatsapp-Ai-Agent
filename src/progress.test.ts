import { describe, expect, it } from 'vitest';
import { completionText, interruptedText, progressText, stoppedText, toolProgressDetail, toolProgressLabel } from './progress.js';

describe('live progress formatting', () => {
  it('keeps thinking visible while showing current and recent activity', () => {
    expect(progressText('Researching the web', 1_000, 46_000)).toBe('🧠 Thinking… · 45s\n↳ Researching the web…');
    expect(progressText('Thinking', 1_000, 46_000, 'Checking  several\noptions', ['Reading URL']))
      .toBe('🧠 Thinking… · 45s\n↳ Working out the next step…\nChecking several options\n\nRecent:\n• Reading URL');
    expect(completionText(true, 1_000, 66_000)).toBe('✅ Completed · 1m 5s');
    expect(stoppedText(1_000, 66_000)).toBe('⛔ Stopped · 1m 5s');
    expect(interruptedText(1_000, 66_000)).toContain('Interrupted by a restart');
  });

  it('collapses pathological repeated streaming status text', () => {
    expect(progressText('Thinking', 0, 2_000, 'producing'.repeat(20)))
      .toBe('🧠 Thinking… · 2s\n↳ Working out the next step…\nproducing…');
  });

  it('maps real tool activity to useful status labels', () => {
    expect(toolProgressLabel('search_web', '{}')).toBe('Researching the web');
    expect(toolProgressLabel('shell_command', '{"command":"npm test"}')).toBe('Running tests');
    expect(toolProgressLabel('shell_command', '{"command":"apt install ffmpeg"}')).toBe('Installing dependencies');
    expect(toolProgressLabel('shell_command', '{"command":"rg TODO src"}')).toBe('Inspecting files');
    expect(toolProgressDetail('search_web', '{"query":"latest Gemini release"}')).toBe('Query: latest Gemini release');
    expect(toolProgressDetail('shell_command', '{"command":"API_TOKEN=secret npm test"}'))
      .toBe('Command: API_TOKEN=[hidden] npm test');
  });
});
