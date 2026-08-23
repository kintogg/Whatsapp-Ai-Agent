import { describe, expect, it } from 'vitest';
import { isBotServiceControlCommand, vttToTranscript } from './agent-runtime.js';

describe('YouTube captions', () => {
  it('removes VTT markup and overlapping rolling captions', () => {
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:02.000
<c>Hello world</c>

00:00:02.000 --> 00:00:04.000
Hello world this is a test

00:00:04.000 --> 00:00:06.000
this is a test &amp; it works
`;
    expect(vttToTranscript(vtt)).toBe('Hello world this is a test & it works');
  });
});

describe('bot self-management guard', () => {
  it('blocks direct stop/restart commands without blocking ordinary systemctl inspection', () => {
    expect(isBotServiceControlCommand('sudo systemctl restart wa-ai-bot.service')).toBe(true);
    expect(isBotServiceControlCommand('service wa-ai-bot stop')).toBe(true);
    expect(isBotServiceControlCommand('systemctl status wa-ai-bot.service')).toBe(false);
    expect(isBotServiceControlCommand('systemctl restart nginx')).toBe(false);
  });
});
