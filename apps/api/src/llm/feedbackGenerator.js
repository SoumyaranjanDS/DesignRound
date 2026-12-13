import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { getLLMClient, getModel } from '../../config/llm.js';
import { logger } from '../../config/logger.js';
import { generateMockDetailedFeedback } from './mockProvider.js';
import { callWithRetryAndTimeout, recordTokenUsage, stripThinkingTags } from './qwenHelpers.js';
import { verifyQuoteEvidence } from './evaluator.js';
import { computeRubricCoverage } from '../engine/rubric.js';
import { formatGraphCompact } from '../engine/turnAssembler.js';
import { tokenBudgeter } from './tokenBudgeter.js';

export const DetailedFeedbackSchema = z.object({
  overallSummary: z.string().min(1),
  strengths: z.array(z.string()).min(1),
  areasToImprove: z.array(z.string()).min(1),
  recommendations: z.array(z.string()).min(1),
  evidenceQuotes: z
    .array(
      z.object({
        quote: z.string(),
        context: z.string(),
      })
    )
    .default([]),
});

const FEEDBACK_SYSTEM_PROMPT = [
  'You are a senior engineering interviewer writing a thorough, constructive post-interview feedback report.',
  'Given the transcript, periodic interviewer notes, diagram state, revisions, and quote-verified rubric counts, return JSON only matching:',
  '{ "overallSummary": string, "strengths": [string], "areasToImprove": [string], "recommendations": [string], "evidenceQuotes": [{ "quote": string, "context": string }] }',
  'Rules:',
  '- Be specific, honest, and grounded ONLY in what the candidate actually said or drew.',
  '- Give 3 concrete strengths (or fewer if very short session), 3 areas to improve, and 3 actionable next-step recommendations.',
  '- Return valid JSON only.',
].join('\n');

function buildFallbackFeedback(sessionState, coverage, problem) {
  const candidateMsgs = sessionState.transcript.filter((t) => t.role === 'candidate');
  const nodeLabels = (sessionState.graph?.nodes || [])
    .map((n) => n.label || n.kind)
    .filter(Boolean);

  return {
    overallSummary: `Completed ${candidateMsgs.length} candidate turns on "${problem.title}" with ${nodeLabels.length} components mapped on the whiteboard and ${coverage.totalCovered}/${coverage.totalItems} rubric areas demonstrated.`,
    strengths:
      nodeLabels.length > 0
        ? [`Modeled concrete architecture components (${nodeLabels.slice(0, 4).join(', ')}).`]
        : ['Engaged with the interviewer during the session.'],
    areasToImprove: [
      'Quantify traffic scale, read/write ratios, and storage estimates explicitly.',
      'Discuss bottlenecks, caching trade-offs, and failure/failover strategies in deeper detail.',
    ],
    recommendations: [
      `Practice walking through end-to-end read and write paths on ${problem.title}.`,
      'Call out concrete trade-offs (latency vs. consistency, cost vs. durability) as you draw.',
      'Include failure scenarios (single points of failure, hot keys, monitoring) before wrapping up.',
    ],
    evidenceQuotes: candidateMsgs.slice(0, 3).map((m) => ({
      quote: m.text.slice(0, 120),
      context: 'Candidate explanation',
    })),
  };
}

/**
 * Generates a detailed end-of-interview feedback report combining deterministic
 * rubric coverage, accumulated interval notes, and Qwen qualitative synthesis.
 */
export async function generateDetailedFeedback({
  sessionState,
  problem,
  llmClient = null,
  model = null,
}) {
  const coverage = computeRubricCoverage(sessionState, problem);
  const notes = sessionState.interviewerNotes || [];
  const candidateTurns = sessionState.transcript.filter((t) => t.role === 'candidate');

  if (candidateTurns.length === 0) {
    return {
      coverage,
      intervalNotes: notes,
      ...buildFallbackFeedback(sessionState, coverage, problem),
    };
  }

  if (!llmClient && getEnv().llmMock) {
    const parsed = DetailedFeedbackSchema.parse(
      generateMockDetailedFeedback({ sessionState, problem, coverage })
    );
    const verifiedQuotes = (parsed.evidenceQuotes || []).filter((q) =>
      verifyQuoteEvidence(q.quote, { sessionState })
    );
    return {
      coverage,
      intervalNotes: notes,
      ...parsed,
      evidenceQuotes: verifiedQuotes,
    };
  }

  try {
    const client = llmClient || getLLMClient();
    const resolvedModel = model || getModel('smart');

    const userPrompt = [
      `Problem: ${problem.title} — ${problem.prompt}`,
      `Deterministic rubric coverage: ${coverage.totalCovered}/${coverage.totalItems} items (${Math.round(coverage.overallRatio * 100)}%)`,
      `Phase breakdown: ${JSON.stringify(coverage.phaseScores)}`,
      `Final diagram: ${formatGraphCompact(sessionState.graph)}`,
      `Design revisions: ${JSON.stringify(sessionState.revisionHistory || [])}`,
      `Periodic interviewer notes: ${JSON.stringify(notes.slice(-12))}`,
      '',
      'Transcript:',
      ...sessionState.transcript.slice(-24).map((m) => `${m.role}: ${m.text}`),
    ].join('\n');

    const isQwen = String(resolvedModel).toLowerCase().includes('qwen');
    const response = await callWithRetryAndTimeout(
      (signal) =>
        tokenBudgeter.runChatCompletion({
          client,
          callType: 'feedback',
          signal,
          params: {
            model: resolvedModel,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            max_tokens: 550,
            ...(isQwen ? { reasoning_effort: 'none' } : {}),
            messages: [
              { role: 'system', content: FEEDBACK_SYSTEM_PROMPT },
              { role: 'user', content: userPrompt },
            ],
          },
        }),
      { timeoutMs: 8000, maxRetries: 1, model: resolvedModel }
    );

    if (response?.usage) {
      recordTokenUsage(sessionState, response.usage, { model: resolvedModel, callType: 'feedback' });
    }

    const raw = stripThinkingTags(response?.choices?.[0]?.message?.content || '');
    const cleaned = raw
      .replace(/^```json\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed = DetailedFeedbackSchema.parse(JSON.parse(cleaned));
    const verifiedQuotes = (parsed.evidenceQuotes || []).filter((q) =>
      verifyQuoteEvidence(q.quote, { sessionState })
    );

    return {
      coverage,
      intervalNotes: notes,
      ...parsed,
      evidenceQuotes: verifiedQuotes,
    };
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Detailed feedback LLM failed; returning deterministic fallback'
    );
    return {
      coverage,
      intervalNotes: notes,
      ...buildFallbackFeedback(sessionState, coverage, problem),
    };
  }
}
