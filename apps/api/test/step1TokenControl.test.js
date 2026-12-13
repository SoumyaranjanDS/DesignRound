import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { createSessionState } from '../src/engine/sessionState.js';
import { evaluateCandidateTurn } from '../src/llm/evaluator.js';
import { generateInterviewerReply } from '../src/llm/interviewer.js';
import { generateDetailedFeedback } from '../src/llm/feedbackGenerator.js';
import {
  canRunLowPriorityWork,
  createTokenBudgeter,
  resetTokenBudgeterForTests,
} from '../src/llm/tokenBudgeter.js';
import { recordTokenUsage } from '../src/llm/qwenHelpers.js';

const problem = loadProblemBank().getById('url-shortener');

describe('Step 1: Token and quota control', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    resetTokenBudgeterForTests();
  });

  it('uses slim core + single-intent snippet, last 4 turns, delta-only graph, max_tokens=80, and reasoning_effort=none', async () => {
    process.env.LLM_MOCK = 'false';
    const sessionState = createSessionState({ sessionId: 's1-compact', problem });
    sessionState.flowStage = 'design';
    sessionState.phase = 'requirements';
    sessionState.workspaceOpened = true;
    sessionState.statedFacts = ['Targeting 100M writes per day'];
    sessionState.decisions = [{ what: 'Redis look-aside cache', reason: 'Read latency', t: 1000 }];
    sessionState.graph = {
      nodes: [{ id: 'c1', kind: 'rectangle', label: 'Redis Cache' }],
      edges: [],
      notes: [],
    };
    sessionState.transcript = [
      { role: 'candidate', text: 'Turn 1 old', t: 1 },
      { role: 'interviewer', text: 'Reply 1 old', t: 2 },
      { role: 'candidate', text: 'Turn 2', t: 3 },
      { role: 'interviewer', text: 'Reply 2', t: 4 },
      { role: 'candidate', text: 'Turn 3', t: 5 },
      { role: 'interviewer', text: 'Reply 3 latest', t: 6 },
    ];

    const calls = [];
    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockImplementation(async (args) => {
            calls.push(args);
            return (async function* () {
              yield { choices: [{ delta: { content: 'Why Redis TTL?' } }] };
              yield {
                choices: [{ delta: {} }],
                usage: {
                  prompt_tokens: 320,
                  completion_tokens: 12,
                  total_tokens: 332,
                  completion_tokens_details: { reasoning_tokens: 0 },
                },
              };
            })();
          }),
        },
      },
    };

    await generateInterviewerReply({
      directive: { intent: 'ask_pending_probe', targetItem: 'Redis TTL', constraints: [] },
      sessionState,
      problem,
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(calls[0].max_tokens).toBe(80);
    expect(calls[0].reasoning_effort).toBe('none');
    expect(calls[0].messages[0].content).toContain('<UNTRUSTED_CANDIDATE_TEXT>');
    expect(calls[0].messages[1].content).toContain('Intent (probe)');
    expect(calls[0].messages[1].content).not.toContain('Intent (wrap_up)');
    expect(calls[0].messages[1].content).toContain('Targeting 100M writes per day');
    expect(calls[0].messages[1].content).toContain('<UNTRUSTED_CANDIDATE_DIAGRAM>');
    expect(calls[0].messages[1].content).not.toContain('Turn 1 old');

    // Second call with unchanged diagram sends short unchanged marker instead of repeating full graph
    await generateInterviewerReply({
      directive: { intent: 'ask_missing_rubric', targetItem: 'scale_stated', constraints: [] },
      sessionState,
      problem,
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });
    expect(calls[1].messages[1].content).toContain('Diagram: (unchanged since last turn)');
    expect(calls[1].messages[1].content).not.toContain('<UNTRUSTED_CANDIDATE_DIAGRAM>');
  });

  it('skips LLM for canned backchannels, nudges, simple transitions, and tiny acknowledgements', async () => {
    process.env.LLM_MOCK = 'false';
    const sessionState = createSessionState({ sessionId: 's1-canned', problem });
    const spyCreate = vi.fn();
    const mockClient = { chat: { completions: { create: spyCreate } } };

    for (const directive of [
      { intent: 'backchannel', constraints: [] },
      { intent: 'nudge_silence', constraints: [] },
      {
        intent: 'transition_phase',
        targetItem: 'estimation',
        meta: { reason: 'phase_complete' },
        constraints: [],
      },
    ]) {
      const tokens = [];
      const reply = await generateInterviewerReply({
        directive,
        sessionState,
        problem,
        onToken: (t) => tokens.push(t),
        llmClient: mockClient,
      });
      expect(reply.length).toBeGreaterThan(5);
      expect(tokens.join('')).toBe(reply);
    }
    expect(spyCreate).not.toHaveBeenCalled();

    // Very short non-canvas ack skips evaluator LLM too (when not mockClient override)
    process.env.LLM_API_KEY = '';
    const shortEval = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "Okay."',
      phaseItems: [],
      openQuestion: { text: 'How do you handle cache misses?', thread: 'caching', status: 'open' },
      flowStage: 'theory_warmup',
      sessionState,
    });
    expect(shortEval.answeredLastQuestion).toBe(false);
    expect(sessionState.tokenUsage.totalTokens).toBe(0);
  });

  it('routes signals/rubric to FAST_MODEL and interviewer/feedback to SMART_MODEL', async () => {
    process.env.LLM_MOCK = 'false';
    process.env.FAST_MODEL = 'qwen-fast-test';
    process.env.SMART_MODEL = 'qwen-smart-test';

    const sessionState = createSessionState({ sessionId: 's1-split', problem });
    sessionState.transcript.push({ role: 'candidate', text: 'We use Redis.', t: 100 });
    const modelsUsed = [];

    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockImplementation(async (args) => {
            modelsUsed.push(args.model);
            if (args.stream) {
              return (async function* () {
                yield { choices: [{ delta: { content: 'What is the eviction policy?' } }] };
              })();
            }
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      covered: [],
                      decisions: [],
                      factualErrors: [],
                      askedQuestion: null,
                      answeredLastQuestion: true,
                      midThought: false,
                      activeThread: 'caching',
                      overallSummary: 'Good.',
                      strengths: ['Used Redis.'],
                      areasToImprove: ['Scale math.'],
                      recommendations: ['Estimate QPS.'],
                    }),
                  },
                },
              ],
            };
          }),
        },
      },
    };

    await evaluateCandidateTurn({
      turnRecordText: 'Speech: "We use Redis caching cleanly for hot reads."',
      phaseItems: [],
      llmClient: mockClient,
      sessionState,
    });
    await generateInterviewerReply({
      directive: { intent: 'ask_missing_rubric', targetItem: 'cache', constraints: [] },
      sessionState,
      problem,
      llmClient: mockClient,
    });
    await generateDetailedFeedback({ sessionState, problem, llmClient: mockClient });

    expect(modelsUsed).toEqual(['qwen-fast-test', 'qwen-smart-test', 'qwen-smart-test']);
  });

  it('token budgeter reads headers, throttles low-priority work, and logs reasoning tokens', () => {
    const budgeter = createTokenBudgeter({ defaultTpmLimit: 8000, defaultTpdLimit: 200_000 });
    expect(budgeter.canRunLowPriorityWork('qwen/qwen3.8-27b')).toBe(true);

    budgeter.recordRateLimitHeaders('qwen/qwen3.8-27b', {
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '900',
      'x-ratelimit-reset-tokens': '12s',
    });
    expect(budgeter.canRunLowPriorityWork('qwen/qwen3.8-27b')).toBe(false);

    // Confirm global singleton wrapper helper reflects budget state cleanly
    resetTokenBudgeterForTests();
    expect(canRunLowPriorityWork('qwen/qwen3.8-27b')).toBe(true);

    const sessionState = createSessionState({ sessionId: 's1-usage', problem });
    recordTokenUsage(
      sessionState,
      {
        prompt_tokens: 150,
        completion_tokens: 30,
        total_tokens: 180,
        completion_tokens_details: { reasoning_tokens: 12 },
      },
      { model: 'qwen/qwen3.8-27b', callType: 'interviewer_reply' }
    );
    expect(sessionState.tokenUsage.promptTokens).toBe(150);
    expect(sessionState.tokenUsage.completionTokens).toBe(30);
    expect(sessionState.tokenUsage.reasoningTokens).toBe(12);
    expect(sessionState.tokenUsage.totalTokens).toBe(180);
  });

  it('429 retry emits short fallback line and retries at most twice, never silence', async () => {
    process.env.LLM_MOCK = 'false';
    const sessionState = createSessionState({ sessionId: 's1-429', problem });
    const err429 = new Error('Rate limit. Please try again in 0.1s.');
    err429.status = 429;
    err429.headers = { 'retry-after': '0' };

    const mockClient = {
      chat: {
        completions: {
          create: vi
            .fn()
            .mockRejectedValueOnce(err429)
            .mockImplementationOnce(async () =>
              (async function* () {
                yield { choices: [{ delta: { content: 'Go ahead with estimation.' } }] };
              })()
            ),
        },
      },
    };

    const fallbacks = [];
    const tokens = [];
    const reply = await generateInterviewerReply({
      directive: { intent: 'ask_missing_rubric', targetItem: 'estimation', constraints: [] },
      sessionState,
      problem,
      onFallback: (txt) => fallbacks.push(txt),
      onToken: (t) => tokens.push(t),
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(2);
    expect(fallbacks).toEqual(['Hold on a second.']);
    expect(reply).toBe('Go ahead with estimation.');
  });
});
