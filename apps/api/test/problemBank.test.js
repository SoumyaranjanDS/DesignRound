import { describe, expect, it } from 'vitest';
import { loadProblemBank, toPublicProblem } from '../src/problems/problemBank.js';

describe('problem bank loader', () => {
  it('loads and Zod-validates all 11 problems from content/problems', () => {
    const bank = loadProblemBank();
    const all = bank.listAll();

    expect(all.length).toBeGreaterThanOrEqual(11);
    expect(bank.getById('url-shortener')?.level).toBe('beginner');
    expect(bank.getById('news-feed')?.level).toBe('intermediate');
    expect(bank.getById('chat-system')?.level).toBe('intermediate');
  });

  it('strips server-only rubric, hiddenRequirements, and probes in public view', () => {
    const bank = loadProblemBank();
    const pub = toPublicProblem(bank.getById('url-shortener'));

    expect(Object.keys(pub).sort()).toEqual(['id', 'level', 'prompt', 'title']);
    expect(pub.hiddenRequirements).toBeUndefined();
    expect(pub.probes).toBeUndefined();
    expect(pub.expectedComponents).toBeUndefined();
  });
});
