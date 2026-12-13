import { describe, expect, it, vi } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { createSessionState } from '../src/engine/sessionState.js';
import { decideNaturalAction, maybeRecordIntervalNote } from '../src/engine/naturalFlow.js';
import { generateDetailedFeedback } from '../src/llm/feedbackGenerator.js';
import { extractTurnSignals } from '../src/llm/evaluator.js';

const problem = loadProblemBank().getById('url-shortener');

describe('natural interview flow, structured signals, floor control, and detailed feedback', () => {
  it('uses structured signals + deterministic Director (never silence or mid-question) to open whiteboard', async () => {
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

    // Candidate introduces themselves -> interviewer starts theory_warmup
    const d1 = decideNaturalAction(state, {
      signals: {
        answeredLastQuestion: true,
        midThought: false,
        askedQuestion: null,
        activeThread: 'warmup_intro',
      },
      candidateText: 'I build Node APIs',
      nowMs: 25000,
      problem,
    });
    expect(state.flowStage).toBe('theory_warmup');
    expect(d1.targetItem).toBe('theory_warmup_q1');
    expect(state.openQuestion.status).toBe('open');
    expect(state.workspaceOpened).toBe(false);

    // Candidate asks clarification -> answers without advancing theoryTurns
    const clarify = decideNaturalAction(state, {
      signals: {
        answeredLastQuestion: false,
        midThought: false,
        askedQuestion: 'Could you repeat that?',
      },
      candidateText: 'Could you repeat that?',
      nowMs: 28000,
      problem,
    });
    expect(clarify.intent).toBe('answer_question');
    expect(state.theoryTurns).toBe(0);
    expect(state.workspaceOpened).toBe(false);

    // Incomplete answer on Q1 -> stays on follow_up_open_question
    const followUp = decideNaturalAction(state, {
      signals: {
        answeredLastQuestion: false,
        midThought: false,
        activeThread: state.openQuestion.thread,
      },
      candidateText: 'It helps reads.',
      nowMs: 31000,
      problem,
    });
    expect(followUp.intent).toBe('follow_up_open_question');
    expect(state.theoryTurns).toBe(0);

    // Complete answers Q1 and Q2 -> deterministic transition to design + workspaceOpened
    decideNaturalAction(state, {
      signals: { answeredLastQuestion: true, midThought: false },
      candidateText: 'Redis caches hot keys in memory.',
      nowMs: 34000,
      problem,
    });
    expect(state.theoryTurns).toBe(1);
    expect(state.workspaceOpened).toBe(false);

    // Even if warmup timer elapsed, incomplete openQuestion must NOT open the whiteboard yet
    const blockedByOpen = decideNaturalAction(state, {
      signals: { answeredLastQuestion: false, midThought: false },
      candidateText: 'Let me think...',
      nowMs: 200_000,
      warmupMaxMs: 180_000,
      problem,
    });
    expect(blockedByOpen.intent).toBe('follow_up_open_question');
    expect(state.workspaceOpened).toBe(false);

    const dReady = decideNaturalAction(state, {
      signals: { answeredLastQuestion: true, midThought: false },
      candidateText: 'Consistent hashing limits key remapping when scaling nodes.',
      nowMs: 205_000,
      problem,
    });
    expect(state.flowStage).toBe('design');
    expect(state.phase).toBe('requirements');
    expect(state.workspaceOpened).toBe(true);
    expect(dReady.intent).toBe('transition_phase');
    expect(dReady.meta.openWorkspace).toBe(true);

    // Verify extractTurnSignals validates JSON cleanly via mock LLM
    const extracted = await extractTurnSignals({
      turnRecordText: 'Speech: "I use LRU eviction so stale links expire."',
      openQuestion: state.openQuestion,
      flowStage: 'design',
      llmClient: {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      answeredLastQuestion: true,
                      midThought: false,
                      askedQuestion: null,
                      activeThread: 'caching',
                    }),
                  },
                },
              ],
            }),
          },
        },
      },
    });
    expect(extracted).toEqual({
      answeredLastQuestion: true,
      midThought: false,
      askedQuestion: null,
      activeThread: 'caching',
    });
  });

  it('lets candidate drive during design and records interval notes', () => {
    const state = createSessionState({ sessionId: 'n2', problem, startedAt: 0 });
    state.flowStage = 'design';
    state.phase = 'high_level';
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
      signals: { answeredLastQuestion: true, midThought: false, activeThread: 'caching' },
      candidateText: 'Reads hit Redis first before DynamoDB.',
      nowMs: 2500,
      problem,
    });
    expect(followUp.intent).toBe('ask_missing_rubric');
    expect(followUp.targetItem).toBe('core_use_cases_traced');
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
                    recommendations: ['Quantify cache hit ratio and eviction policies next round.'],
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

    const llmFeedback = await generateDetailedFeedback({
      sessionState: state,
      problem,
      llmClient: mockClient,
    });
    expect(llmFeedback.overallSummary).toContain('Solid foundation');
    expect(llmFeedback.intervalNotes).toHaveLength(1);

    const fallbackFeedback = await generateDetailedFeedback({
      sessionState: state,
      problem,
      llmClient: {
        chat: { completions: { create: vi.fn().mockRejectedValue(new Error('offline')) } },
      },
    });
    expect(fallbackFeedback.overallSummary).toContain('URL Shortener');
    expect(fallbackFeedback.strengths.length).toBeGreaterThan(0);
  });

  it('always answers explicit chat messages even when interviewer talk share > 30% or user was just typing', () => {
    const state = createSessionState({ sessionId: 'n2', problem, startedAt: 0 });
    state.flowStage = 'design';
    state.phase = 'requirements';
    state.workspaceOpened = true;
    state.lastTypingT = 9_500;
    state.speechStats.interviewerMs = 50_000;
    state.speechStats.candidateMs = 10_000;

    const dir = decideNaturalAction(state, {
      signals: { answeredLastQuestion: true, midThought: false },
      candidateText: 'I plan to separate read and write paths.',
      nowMs: 10_000,
      problem,
      explicitChatTurn: true,
    });
    expect(dir.shouldSpeak).toBe(true);
    expect(dir.intent).not.toBe('no_reply');
    expect(dir.intent).not.toBe('wait_floor');
  });

  it('never locks out consecutive voice turns with repeated no_reply during design', () => {
    const state = createSessionState({ sessionId: 'n3', problem, startedAt: 0 });
    state.flowStage = 'design';
    state.phase = 'requirements';
    state.workspaceOpened = true;
    state.speechStats.interviewerMs = 50_000;
    state.speechStats.candidateMs = 10_000;

    const first = decideNaturalAction(state, {
      signals: { answeredLastQuestion: true, midThought: false },
      candidateText: 'I will support custom aliases and analytics.',
      nowMs: 10_000,
      problem,
      explicitChatTurn: false,
    });
    expect(first.intent).toBe('no_reply');

    const second = decideNaturalAction(state, {
      signals: { answeredLastQuestion: true, midThought: false },
      candidateText: 'We can also set expiration TTLs on links.',
      nowMs: 25_000,
      problem,
      explicitChatTurn: false,
    });
    expect(second.shouldSpeak).toBe(true);
    expect(second.intent).not.toBe('no_reply');
  });
});
