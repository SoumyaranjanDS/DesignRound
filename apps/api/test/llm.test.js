import { describe, expect, it, vi } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { createSessionState } from '../src/engine/sessionState.js';
import { evaluateCandidateTurn } from '../src/llm/evaluator.js';
import { generateInterviewerReply } from '../src/llm/interviewer.js';
import { createThinkTagStreamFilter, stripThinkingTags } from '../src/llm/qwenHelpers.js';

const problem = loadProblemBank().getById('url-shortener');

describe('Qwen helpers, evaluator golden tests, and interviewer streaming', () => {
  it('strips <think>...</think> blocks both statically and across stream chunk boundaries', () => {
    expect(stripThinkingTags('<think>internal reasoning</think>{"ok":true}')).toBe('{"ok":true}');

    const filter = createThinkTagStreamFilter();
    const parts = [
      filter.push('<thi'),
      filter.push('nk>step 1'),
      filter.push(' step 2</thi'),
      filter.push('nk>Hello '),
      filter.push('candidate!'),
      filter.flush(),
    ];
    expect(parts.join('')).toBe('Hello candidate!');
  });

  it('evaluator validates golden JSON fixture, filters out unknown rubric IDs, and tracks tokens', async () => {
    const sessionState = createSessionState({ sessionId: 's1', problem });
    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
            choices: [
              {
                message: {
                  content:
                    '<think>checking rubric</think>{"covered":[{"id":"restated_problem","quote":"We are building a bit.ly URL shortener"},{"id":"nonexistent_id","quote":"fake"}],"decisions":[],"factualErrors":[],"askedQuestion":null}',
                },
              },
            ],
          }),
        },
      },
    };

    const result = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "We are building a bit.ly URL shortener"',
      phaseItems: [{ id: 'restated_problem', description: 'Restated problem' }],
      expectedComponents: problem.expectedComponents,
      sessionState,
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(result.covered).toEqual([
      { id: 'restated_problem', quote: 'We are building a bit.ly URL shortener' },
    ]);
    expect(sessionState.tokenUsage.totalTokens).toBe(165);
  });

  it('evaluator retries once on invalid JSON and skips gracefully if still invalid', async () => {
    const mockClient = {
      chat: {
        completions: {
          create: vi
            .fn()
            .mockResolvedValueOnce({ choices: [{ message: { content: 'not json' } }] })
            .mockResolvedValueOnce({ choices: [{ message: { content: '{bad}' } }] }),
        },
      },
    };

    const result = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "Hello"',
      phaseItems: [{ id: 'restated_problem', description: 'Restated problem' }],
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      covered: [],
      partial: [],
      decisions: [],
      factualErrors: [],
      askedQuestion: null,
      answeredLastQuestion: true,
      midThought: false,
      activeThread: null,
    });

    // Rejects hallucinated quote not grounded in candidate transcript or diagram
    const hallucinatedClient = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    covered: [
                      {
                        id: 'restated_problem',
                        quote: 'Multi-region Kafka consumer group rebalancing strategy',
                      },
                    ],
                    decisions: [],
                    factualErrors: [],
                    askedQuestion: null,
                  }),
                },
              },
            ],
          }),
        },
      },
    };
    const verified = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "I am scaling a URL shortener."',
      phaseItems: [{ id: 'restated_problem', description: 'Restated problem' }],
      llmClient: hallucinatedClient,
    });
    expect(verified.covered).toEqual([]);
  });

  it('evaluator retries on 429 rate limit and succeeds', async () => {
    const err429 = new Error('Rate limited');
    err429.status = 429;

    const mockClient = {
      chat: {
        completions: {
          create: vi
            .fn()
            .mockRejectedValueOnce(err429)
            .mockResolvedValueOnce({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      covered: [],
                      decisions: [],
                      factualErrors: [],
                      askedQuestion: 'Do we need custom aliases?',
                    }),
                  },
                },
              ],
            }),
        },
      },
    };

    const result = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "Do we need custom aliases?"',
      phaseItems: [{ id: 'restated_problem', description: 'Restated problem' }],
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(2);
    expect(result.askedQuestion).toBe('Do we need custom aliases?');
  });

  it('interviewer streams clean tokens, hides hiddenRequirements unless answering question, and enforces token cap', async () => {
    const sessionState = createSessionState({ sessionId: 's2', problem, tokenCap: 500 });
    const streamedTokens = [];

    let capturedPrompt = '';
    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockImplementation(async (args) => {
            capturedPrompt = args.messages[1].content;
            return (async function* () {
              yield { choices: [{ delta: { content: '<think>plan</think>' } }] };
              yield { choices: [{ delta: { content: 'Got it. ' } }] };
              yield {
                choices: [{ delta: { content: 'What scale are we targeting?' } }],
                usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
              };
            })();
          }),
        },
      },
    };

    const reply = await generateInterviewerReply({
      directive: {
        intent: 'ask_missing_rubric',
        targetItem: 'scale_stated',
        constraints: ['Ask about scale'],
      },
      sessionState,
      problem,
      onToken: (tok) => streamedTokens.push(tok),
      llmClient: mockClient,
      model: 'qwen/qwen3.8-27b',
    });

    expect(reply).toBe('Got it. What scale are we targeting?');
    expect(streamedTokens.join('')).toBe('Got it. What scale are we targeting?');
    expect(capturedPrompt).toContain('Hidden requirements: [WITHHELD]');
    expect(sessionState.tokenUsage.totalTokens).toBe(95);

    // Enforces token cap cleanly
    sessionState.tokenUsage.totalTokens = 500;
    const capReply = await generateInterviewerReply({
      directive: { intent: 'backchannel', constraints: [] },
      sessionState,
      problem,
      llmClient: mockClient,
    });
    expect(capReply).toContain('token limit');
  });

  it('interviewer returns contextual fallback quickly when 429 retry-after exceeds max wait window', async () => {
    const err429 = new Error('429 Rate limit reached. Please try again in 14.5s.');
    err429.status = 429;
    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(err429),
        },
      },
    };
    const fallbacks = [];
    const sessionState = createSessionState({ sessionId: 's3', problem });
    const t0 = Date.now();
    const reply = await generateInterviewerReply({
      directive: { intent: 'answer_question', targetItem: 'scale', constraints: [] },
      sessionState,
      problem,
      onFallback: (txt) => fallbacks.push(txt),
      llmClient: mockClient,
    });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(reply.length).toBeGreaterThan(10);
    expect(fallbacks).toEqual([reply]);
  });
});
