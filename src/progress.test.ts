import { describe, expect, it } from 'vitest';
import { completionText, interruptedText, progressText, stoppedText, toolProgressLabel } from './progress.js';

describe('live progress formatting', () => {
  it('shows elapsed time without exposing model reasoning', () => {
    expect(progressText('Researching the web', 1_000, 46_000)).toBe('⏳ Researching the web… · 45s');
    expect(progressText('Thinking', 1_000, 46_000, 'Checking  several\noptions')).toBe('⏳ Thinking… · 45s\nChecking several options');
    expect(completionText(true, 1_000, 66_000)).toBe('✅ Completed · 1m 5s');
    expect(stoppedText(1_000, 66_000)).toBe('⛔ Stopped · 1m 5s');
    expect(interruptedText(1_000, 66_000)).toContain('Interrupted by a restart');
  });

  it('collapses pathological repeated streaming status text', () => {
    expect(progressText('Thinking', 0, 2_000, 'producing'.repeat(20)))
      .toBe('⏳ Thinking… · 2s\nproducing…');
  });

  it('maps real tool activity to useful status labels', () => {
    expect(toolProgressLabel('search_web', '{}')).toBe('Researching the web');
    expect(toolProgressLabel('shell_command', '{"command":"npm test"}')).toBe('Running tests');
    expect(toolProgressLabel('shell_command', '{"command":"apt install ffmpeg"}')).toBe('Installing dependencies');
    expect(toolProgressLabel('shell_command', '{"command":"rg TODO src"}')).toBe('Inspecting files');
  });
});
