import { describe, expect, it } from 'vitest';
import { vttToTranscript } from './agent-runtime.js';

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
