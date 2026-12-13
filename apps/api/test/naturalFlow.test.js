import { describe, expect, it, vi } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { createSessionState } from '../src/engine/sessionState.js';
import { decideNaturalAction, maybeRecordIntervalNote } from '../src/engine/naturalFlow.js';
import { generateDetailedFeedback } from '../src/llm/feedbackGenerator.js';
import { generateInterviewerReply } from '../src/llm/interviewer.js';

const problem = loadProblemBank().getById('url-shortener');

describe('natural interview flow, interval notes, and detailed feedback', () => {
  it('progresses warmup_intro -> theory_warmup without silence or clarification jumps and strips [[OPEN_WHITEBOARD]] cleanly', async () => {
    const state = createSessionState({ sessionId: 'n1', problem, startedAt: 0 });
    expect(state.flowStage).toBe('warmup_intro');

    // Silence during warmup must NOT open whiteboard or skip intro
    const silenceCheck = decideNaturalAction(state, {
      isSilenceNudge: true,
      nowMs: 18000,
      problem,
    });
    expect(silenceCheck.intent).toBe('nudge_silence');
    expect(state.flowStage).toBe('warmup_intro');
    expect(state.workspaceOpened).toBe(false);

    // Candidate introduces themselves -> interviewer starts conversational theory_warmup
    const d1 = decideNaturalAction(state, {
      candidateText: 'I build Node APIs',
      nowMs: 25000,
      problem,
    });
    expect(state.flowStage).toBe('theory_warmup');
    expect(d1.targetItem).toBe('theory_warmup_start');
    expect(state.workspaceOpened).toBe(false);

    // Candidate clarifies a question -> does NOT force-advance warmup count or open board
    const clarify = decideNaturalAction(state, {
      candidateText: 'Could you repeat that question?',
      nowMs: 28000,
      problem,
    });
    expect(clarify.intent).toBe('answer_question');
    expect(state.theoryTurns).toBe(0);
    expect(state.workspaceOpened).toBe(false);

    // Candidate answers Q1 & Q2 -> AI receives guidance to transition naturally with [[OPEN_WHITEBOARD]]
    decideNaturalAction(state, {
      candidateText: 'Redis caches hot keys in memory.',
      nowMs: 32000,
      problem,
    });
    expect(state.theoryTurns).toBe(1);
    expect(state.workspaceOpened).toBe(false);

    const dReady = decideNaturalAction(state, {
      candidateText: 'Consistent hashing limits key remapping when scaling nodes.',
      nowMs: 40000,
      problem,
    });
    expect(state.theoryTurns).toBe(2);
    expect(dReady.constraints.join(' ')).toContain('[[OPEN_WHITEBOARD]]');

    // Verify interviewer streaming cleanly strips [[OPEN_WHITEBOARD]] split across chunks and invokes callback
    let opened = false;
    const streamedTokens = [];
    const reply = await generateInterviewerReply({
      directive: dReady,
      sessionState: state,
      problem,
      onToken: (tok) => streamedTokens.push(tok),
      onOpenWorkspace: () => {
        opened = true;
      },
      llmClient: {
        chat: {
          completions: {
            create: async () => ({
              async *[Symbol.asyncIterator]() {
                yield { choices: [{ delta: { content: 'Let us design a URL shortener. ' } }] };
                yield { choices: [{ delta: { content: '[[OPEN_WHITE' } }] };
                yield { choices: [{ delta: { content: 'BOARD]]' } }] };
              },
            }),
          },
        },
      },
    });

    expect(opened).toBe(true);
    expect(reply).toBe('Let us design a URL shortener.');
    expect(streamedTokens.join('')).not.toContain('OPEN_WHITEBOARD');
  });

  it('lets candidate drive during design and records interval notes', () => {
    const state = createSessionState({ sessionId: 'n2', problem, startedAt: 0 });
    state.flowStage = 'design';
    state.workspaceOpened = true;
    state.transcript.push(
      { role: 'candidate', text: 'I am adding an API gateway and Redis cache.', t: 1000 },
      { role: 'candidate', text: 'Reads hit Redis first before DynamoDB.', t: 2000 }
    );

    const note = maybeRecordIntervalNote(state, {
      evalResult: {
        covered: [{ id: 'scale_stated', quote: 'Reads hit Redis first' }],
        decisions: [{ what: 'Use Redis cache' }],
      },
      turnSummary: 'Added API Gateway and Redis',
      nowMs: 2000,
    });

    expect(note).not.toBeNull();
    expect(state.interviewerNotes).toHaveLength(1);

    const followUp = decideNaturalAction(state, {
      candidateText: 'Reads hit Redis first before DynamoDB.',
      nowMs: 2500,
      problem,
    });
    expect(followUp.targetItem).toBe('natural_followup');
  });

  it('generates detailed feedback report from LLM or falls back cleanly', async () => {
    const state = createSessionState({ sessionId: 'n3', problem, startedAt: 0 });
    state.flowStage = 'design';
    state.transcript.push({
      role: 'candidate',
      text: 'Use Redis and DynamoDB for 100M links/day',
      t: 1000,
    });
    state.rubric.scale_stated = { covered: true, t: 1000, quote: '100M links/day' };
    maybeRecordIntervalNote(state, {
      force: true,
      turnSummary: 'Strong start on storage',
      nowMs: 1000,
    });

    const mockClient = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overallSummary: 'Solid foundation on storage and caching.',
                    strengths: ['Clearly chose DynamoDB and Redis for read-heavy links.'],
                    areasToImprove: ['Discuss hot-key sharding and failover.'],
                    recommendations: ['Practice failure drills and SPOF analysis.'],
                    evidenceQuotes: [
                      { quote: 'Use Redis and DynamoDB', context: 'Storage choice' },
                    ],
                  }),
                },
              },
            ],
          }),
        },
      },
    };

    const report = await generateDetailedFeedback({
      sessionState: state,
      problem,
      llmClient: mockClient,
    });
    expect(report.overallSummary).toContain('Solid foundation');
    expect(report.intervalNotes).toHaveLength(1);
    expect(report.coverage.totalCovered).toBe(1);

    // Fallback when LLM fails
    const failClient = {
      chat: { completions: { create: vi.fn().mockRejectedValue(new Error('offline')) } },
    };
    const fallback = await generateDetailedFeedback({
      sessionState: state,
      problem,
      llmClient: failClient,
    });
    expect(fallback.strengths.length).toBeGreaterThan(0);
    expect(fallback.recommendations).toHaveLength(3);
  });
});
