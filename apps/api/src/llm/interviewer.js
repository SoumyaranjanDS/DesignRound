import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLLMClient, getModel } from '../../config/llm.js';
import { logger } from '../../config/logger.js';
import { formatGraphCompact } from '../engine/turnAssembler.js';
import {
  callWithRetryAndTimeout,
  createThinkTagStreamFilter,
  isOverTokenCap,
  recordTokenUsage,
  stripThinkingTags,
} from './qwenHelpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.resolve(__dirname, '../../prompts/interviewer.md');

let cachedSystemPrompt = null;

export function getInterviewerSystemPrompt() {
  if (!cachedSystemPrompt) {
    cachedSystemPrompt = fs.readFileSync(PROMPT_PATH, 'utf8').trim();
  }
  return cachedSystemPrompt;
}

function mapDirectiveType(directive) {
  switch (directive.intent) {
    case 'nudge_silence':
      return 'nudge';
    case 'probe_error':
    case 'ask_pending_probe':
      return 'probe';
    case 'ask_missing_rubric':
      return 'leading_question';
    case 'answer_question':
      return 'answer_question';
    case 'transition_phase':
      return directive.targetItem === 'wrap_up' || directive.targetItem === 'completed'
        ? 'wrap_up'
        : 'transition';
    case 'backchannel':
    default:
      return 'backchannel';
  }
}

function buildUserPrompt({ directive, sessionState, problem, turnRecordText }) {
  const recentTranscript = sessionState.transcript.slice(-6).map((t) => {
    const label = t.role === 'candidate' ? 'Candidate' : 'Interviewer';
    return t.role === 'candidate'
      ? `${label}: <UNTRUSTED_CANDIDATE_TEXT>${t.text}</UNTRUSTED_CANDIDATE_TEXT>`
      : `${label}: ${t.text}`;
  });

  // Only include hidden requirements when the Director explicitly instructs answering a question
  const hiddenSlice =
    directive.intent === 'answer_question'
      ? `Hidden requirements (reveal ONLY the part asked): ${problem.hiddenRequirements.join('; ')}`
      : 'Hidden requirements: [WITHHELD]';

  const safeDirective = {
    type: mapDirectiveType(directive),
    intent: directive.intent,
    targetItem: directive.targetItem,
    ...(directive.meta?.hintLevel ? { hintLevel: directive.meta.hintLevel } : {}),
    constraints: directive.constraints,
  };

  return [
    `Problem: ${problem.title} — ${problem.prompt}`,
    `Current phase: ${sessionState.phase}`,
    hiddenSlice,
    `DIRECTIVE: ${JSON.stringify(safeDirective)}`,
    '',
    'Recent transcript (last 6 turns):',
    recentTranscript.length > 0 ? recentTranscript.join('\n') : '(session start)',
    '',
    '<UNTRUSTED_CANDIDATE_DIAGRAM>',
    `Current diagram: ${formatGraphCompact(sessionState.graph)}`,
    '</UNTRUSTED_CANDIDATE_DIAGRAM>',
    '',
    turnRecordText ? `Latest turn:\n${turnRecordText}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Generates the interviewer's reply via Groq Qwen (streaming when supported),
 * stripping any <think> reasoning tags, retrying on 429/slow calls, and emitting
 * "Give me a second." fallback if the LLM takes > 8 s or fails.
 */
export async function generateInterviewerReply({
  directive,
  sessionState,
  problem,
  turnRecordText = '',
  onToken = () => {},
  onFallback = () => {},
  llmClient = null,
  model = null,
}) {
  if (isOverTokenCap(sessionState)) {
    const capMsg =
      'We have reached our session token limit for today. Let us wrap up here and review your progress.';
    onToken(capMsg);
    return capMsg;
  }

  const client = llmClient || getLLMClient();
  const tier =
    directive.intent === 'ask_pending_probe' || directive.intent === 'probe_error'
      ? 'smart'
      : 'fast';
  const resolvedModel = model || getModel(tier);

  const messages = [
    { role: 'system', content: getInterviewerSystemPrompt() },
    {
      role: 'user',
      content: buildUserPrompt({ directive, sessionState, problem, turnRecordText }),
    },
  ];

  async function runSingleAttempt() {
    return callWithRetryAndTimeout(
      async (signal) => {
        const stream = await client.chat.completions.create(
          {
            model: resolvedModel,
            temperature: 0.4,
            max_tokens: 180,
            stream: true,
            stream_options: { include_usage: true },
            messages,
          },
          { signal }
        );

        const filter = createThinkTagStreamFilter();
        let fullText = '';

        for await (const chunk of stream) {
          if (chunk?.usage) {
            recordTokenUsage(sessionState, chunk.usage);
          }
          const delta = chunk?.choices?.[0]?.delta?.content || '';
          if (delta) {
            const cleanPiece = filter.push(delta);
            if (cleanPiece) {
              fullText += cleanPiece;
              onToken(cleanPiece);
            }
          }
        }

        const tail = filter.flush();
        if (tail) {
          fullText += tail;
          onToken(tail);
        }

        return stripThinkingTags(fullText);
      },
      { timeoutMs: 8000, maxRetries: 1 }
    );
  }

  try {
    const reply = await runSingleAttempt();
    if (reply) return reply;
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Interviewer LLM slow or failed; sending fallback and retrying once'
    );
    onFallback('Give me a second.');
    try {
      const retryReply = await runSingleAttempt();
      if (retryReply) return retryReply;
    } catch (retryErr) {
      logger.error({ err: retryErr.message }, 'Interviewer LLM retry failed');
    }
  }

  const safeFallback =
    'Tell me a bit more about how you are thinking about this part of the design.';
  onToken(safeFallback);
  return safeFallback;
}
