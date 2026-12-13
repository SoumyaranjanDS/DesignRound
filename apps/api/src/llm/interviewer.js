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

const OPEN_WORKSPACE_MARKER = '[[OPEN_WHITEBOARD]]';

/**
 * Buffers only trailing partial prefixes of OPEN_WORKSPACE_MARKER so streaming tokens
 * reach TTS/UI cleanly without ever exposing the control tag.
 */
function createMarkerStreamFilter(onOpenWorkspace = () => {}) {
  let tail = '';
  let triggered = false;

  function longestMarkerPrefixLen(str) {
    const maxCheck = Math.min(str.length, OPEN_WORKSPACE_MARKER.length - 1);
    for (let len = maxCheck; len >= 1; len -= 1) {
      if (OPEN_WORKSPACE_MARKER.startsWith(str.slice(-len))) {
        return len;
      }
    }
    return 0;
  }

  function stripMarker(str) {
    if (str.includes(OPEN_WORKSPACE_MARKER)) {
      if (!triggered) {
        triggered = true;
        onOpenWorkspace();
      }
      return str.replaceAll(OPEN_WORKSPACE_MARKER, '');
    }
    return str;
  }

  return {
    push(chunk) {
      if (!chunk) return '';
      const combined = stripMarker(tail + chunk);
      const keep = longestMarkerPrefixLen(combined);
      tail = keep > 0 ? combined.slice(-keep) : '';
      return keep > 0 ? combined.slice(0, -keep) : combined;
    },
    flush() {
      const clean = stripMarker(tail);
      tail = '';
      return clean;
    },
  };
}

function buildUserPrompt({ directive, sessionState, problem, turnRecordText }) {
  const recentTranscript = sessionState.transcript.slice(-10).map((t) => {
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
    `Problem (reveal only when entering or inside the design stage): ${problem.title} — ${problem.prompt}`,
    `Current interview stage: ${sessionState.flowStage || sessionState.phase} (rubric phase tracker: ${sessionState.phase})`,
    hiddenSlice,
    `DIRECTIVE: ${JSON.stringify(safeDirective)}`,
    '',
    'Recent transcript (last 10 turns):',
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
  onOpenWorkspace = () => {},
  abortSignal = null,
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

  let partialText = '';

  async function runSingleAttempt() {
    partialText = '';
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
        const markerFilter = createMarkerStreamFilter(onOpenWorkspace);

        for await (const chunk of stream) {
          if (abortSignal?.aborted) break;
          if (chunk?.usage) {
            recordTokenUsage(sessionState, chunk.usage);
          }
          const delta = chunk?.choices?.[0]?.delta?.content || '';
          if (delta) {
            const cleanPiece = markerFilter.push(filter.push(delta));
            if (cleanPiece) {
              partialText += cleanPiece;
              onToken(cleanPiece);
            }
          }
        }

        if (!abortSignal?.aborted) {
          const tail = markerFilter.push(filter.flush()) + markerFilter.flush();
          if (tail) {
            partialText += tail;
            onToken(tail);
          }
        }

        return stripThinkingTags(partialText).replaceAll(OPEN_WORKSPACE_MARKER, '').trim();
      },
      { timeoutMs: 8000, maxRetries: 1, externalSignal: abortSignal }
    );
  }

  try {
    const reply = await runSingleAttempt();
    if (reply || abortSignal?.aborted) return reply;
  } catch (err) {
    if (abortSignal?.aborted) {
      return stripThinkingTags(partialText);
    }
    logger.warn(
      { err: err.message },
      'Interviewer LLM slow or failed; sending fallback and retrying once'
    );
    onFallback('Give me a second.');
    try {
      const retryReply = await runSingleAttempt();
      if (retryReply || abortSignal?.aborted) return retryReply;
    } catch (retryErr) {
      if (abortSignal?.aborted) return stripThinkingTags(partialText);
      logger.error({ err: retryErr.message }, 'Interviewer LLM retry failed');
    }
  }

  if (abortSignal?.aborted) return stripThinkingTags(partialText);

  const safeFallback =
    'Tell me a bit more about how you are thinking about this part of the design.';
  onToken(safeFallback);
  return safeFallback;
}
