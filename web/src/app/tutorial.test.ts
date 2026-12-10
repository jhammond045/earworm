import { describe, expect, it } from 'vitest';
import { TutorialRunner } from './tutorial';
import { LESSONS, lessonById } from './tutorials';

describe('tutorials', () => {
  it('covers a control for every feature area and only advances on the matching action', () => {
    const targets = new Set(LESSONS.flatMap((l) => l.steps.map((s) => s.target)));
    for (const name of ['mic', 'transport', 'metro', 'pattern', 'layers', 'section-edit', 'capture', 'align', 'influence', 'states', 'pan', 'morph', 'file', 'undo', 'help', 'timeline', 'macros', 'gestures', 'kit', 'tune', 'feel', 'loop', 'layer-edit', 'quantize', 'measure', 'source', 'takes', 'teach', 'wav', 'klont', 'bands']) {
      expect(targets.has(name), name).toBe(true);
    }
    const runner = new TutorialRunner();
    const lesson = lessonById('around')!;
    runner.start(lesson);
    expect(runner.event('metro')).toBe(false);
    expect(runner.step?.id).toBe('play');
    expect(runner.event('play')).toBe(true);
    expect(runner.step?.advance).toBe('next');
    runner.event('next');
    expect(runner.step?.advance).toBe('metro');
  });
});
