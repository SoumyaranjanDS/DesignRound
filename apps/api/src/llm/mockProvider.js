import { formatGraphCompact } from '../engine/turnAssembler.js';

function extractCandidateText(turnRecordText = '', sessionState = null) {
  const speechMatch = /Speech:\s*"([^"]+)"/i.exec(turnRecordText);
  if (speechMatch?.[1]) return speechMatch[1].trim();

  const candidateMatch = /Candidate:\s*(.+)$/im.exec(turnRecordText);
  if (candidateMatch?.[1]) return candidateMatch[1].trim();

  const lastCand = [...(sessionState?.transcript || [])]
    .reverse()
    .find((entry) => entry?.role === 'candidate' && entry.text);
  if (lastCand?.text) return lastCand.text.trim();

  return String(turnRecordText || '').trim();
}

function detectThread(text, flowStage, openQuestion) {
  const lower = text.toLowerCase();
  if (flowStage === 'warmup_intro') return 'warmup_intro';
  if (flowStage === 'theory_warmup') return openQuestion?.thread || 'theory_warmup';
  if (/redis|cache|ttl|evict|hit/.test(lower)) return 'caching';
  if (/postgres|sql|dynamo|shard|db|database|replica|storage/.test(lower)) return 'storage';
  if (/qps|rps|dau|traffic|storage|bandwidth|estimat|billion|million/.test(lower)) {
    return 'estimation';
  }
  if (/api|endpoint|post|get|rest|grpc|schema|table/.test(lower)) return 'api_data';
  if (/fail|down|outage|circuit|retry|monitor|dlq/.test(lower)) return 'failure';
  if (/gateway|balancer|service|queue|kafka|cdn|diagram/.test(lower)) return 'high_level';
  return openQuestion?.thread || 'requirements';
}

function buildVerifiedQuote(utterance, sessionState) {
  if (utterance && utterance.trim().length >= 3) {
    return utterance.trim().slice(0, 120);
  }
  const labels = [
    ...(sessionState?.graph?.nodes || []).map((n) => n.label).filter(Boolean),
    ...(sessionState?.graph?.edges || []).map((e) => e.label).filter(Boolean),
    ...(sessionState?.graph?.notes || []).filter(Boolean),
  ];
  return labels[0] ? String(labels[0]).slice(0, 120) : '';
}

/**
 * Returns schema-valid evaluation JSON (both conversational signals and rubric updates)
 * without making any external LLM call when LLM_MOCK=true.
 */
export function generateMockEvaluation({
  turnRecordText = '',
  phaseItems = [],
  openQuestion = null,
  flowStage = 'warmup_intro',
  activeThread = null,
  sessionState = null,
}) {
  const utterance = extractCandidateText(turnRecordText, sessionState);
  const lower = utterance.toLowerCase();
  const words = utterance.split(/\s+/).filter(Boolean);

  const midThought = /\b(and|so|because|but|or|then)\s*[,.…-]*$/i.test(utterance);
  const looksLikeQuestion =
    utterance.includes('?') ||
    /^(what|how|why|which|should|could|would|do|does|are|is|can)\b/i.test(utterance);
  const askedQuestion = looksLikeQuestion ? utterance.slice(0, 200) : null;
  const dodged = words.length === 0 || /\b(i don't know|not sure|skip)\b/i.test(lower);
  const answeredLastQuestion = !dodged && !midThought;

  const resolvedThread = detectThread(utterance, flowStage, openQuestion) || activeThread;
  const quote = buildVerifiedQuote(utterance, sessionState);
  const covered = [];

  if (phaseItems.length > 0 && quote) {
    const corpus = `${lower} ${formatGraphCompact(sessionState?.graph).toLowerCase()}`;
    for (const item of phaseItems) {
      const descWords = String(item.description || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4);
      const hasKeyword = descWords.some((w) => corpus.includes(w));
      if (hasKeyword) {
        covered.push({ id: item.id, quote });
      }
    }

    if (covered.length === 0 && answeredLastQuestion && !askedQuestion && words.length >= 4) {
      covered.push({ id: phaseItems[0].id, quote });
    }
  }

  const decisions = [];
  if (/redis|cache/.test(lower)) {
    decisions.push({ what: 'Use Redis cache on the hot path', reason: 'Lower read latency' });
  }
  if (/postgres|dynamo|shard/.test(lower)) {
    decisions.push({ what: 'Partition persistent storage by key', reason: 'Scale write throughput' });
  }

  return {
    covered,
    decisions,
    factualErrors: [],
    askedQuestion,
    answeredLastQuestion,
    midThought,
    activeThread: resolvedThread,
  };
}

/**
 * Returns a schema-appropriate spoken interviewer line for LLM_MOCK=true.
 */
export function generateMockInterviewerReply({ directive, sessionState, problem }) {
  const turnCount = sessionState?.transcript?.length || 0;
  const stage = sessionState?.flowStage || sessionState?.phase || 'warmup_intro';

  switch (directive?.intent) {
    case 'backchannel':
      return turnCount % 2 === 0 ? 'Mm-hm, go on.' : 'Okay, keep going.';
    case 'nudge_silence':
      return stage === 'design'
        ? 'Take your time. What component are you thinking about next?'
        : 'Take a second. What kind of systems have you worked on most recently?';
    case 'answer_question': {
      const req = problem?.hiddenRequirements?.[0];
      return req
        ? `Good question. Let us assume ${req}, with much higher read traffic than writes. How would you build around that?`
        : 'Let us target about a hundred million requests a day with low read latency. How does that shape your design?';
    }
    case 'transition_phase':
      if (directive.meta?.completed || directive.targetItem === 'completed') {
        return 'Thanks for walking me through your design today. We will wrap up here and generate your feedback report.';
      }
      if (directive.targetItem === 'wrap_up') {
        return 'We are almost out of time. Can you give me a quick summary of your design and its key trade-offs?';
      }
      if (directive.meta?.openWorkspace) {
        return `Great background. Let us open the whiteboard for ${problem?.title || 'system design'}: ${problem?.prompt || 'Design a scalable service.'} What requirements and scale would you clarify first?`;
      }
      return `Got it, that makes sense. Let us move into ${String(directive.targetItem || 'the next area').replace(/_/g, ' ')}—how would you design that piece?`;
    case 'probe_error':
    case 'ask_pending_probe':
    case 'follow_up_open_question':
      return 'Walk me through why you chose that approach and what happens under a sudden traffic spike.';
    case 'revisit_parking_lot':
      return 'Coming back to what we parked earlier, how would that piece behave at peak load?';
    case 'ask_missing_rubric':
    default:
      if (stage === 'warmup_intro') {
        return 'Nice to meet you. Tell me a bit about your engineering background and recent projects.';
      }
      if (stage === 'theory_warmup') {
        const warmupQuestions = [
          'Good context. When you put a Redis cache in front of a database, how do you prevent cache stampedes on cold keys?',
          'Got it. How would you handle a sudden burst of traffic hitting a single database node?',
        ];
        return warmupQuestions[(sessionState?.theoryTurns || 0) % warmupQuestions.length];
      }
      if (directive?.meta?.itemDescription) {
        return `How are you thinking about ${directive.meta.itemDescription.toLowerCase()} in this architecture?`;
      }
      return 'What is the next component or trade-off you want to walk through?';
  }
}

/**
 * Returns schema-valid detailed feedback for LLM_MOCK=true.
 */
export function generateMockDetailedFeedback({ sessionState, problem, coverage }) {
  const candidateMsgs = (sessionState?.transcript || []).filter((t) => t.role === 'candidate');
  const nodeLabels = (sessionState?.graph?.nodes || [])
    .map((n) => n.label || n.kind)
    .filter(Boolean);

  return {
    overallSummary: `[Mock Mode] Completed ${candidateMsgs.length} turns on "${problem.title}" with ${nodeLabels.length} whiteboard components and ${coverage.totalCovered}/${coverage.totalItems} rubric items covered.`,
    strengths:
      nodeLabels.length > 0
        ? [`Outlined concrete architecture elements (${nodeLabels.slice(0, 4).join(', ')}).`]
        : ['Communicated design thinking clearly through the interview stages.'],
    areasToImprove: [
      'Quantify peak read/write QPS and storage growth early in estimation.',
      'Detail failover paths and cache invalidation behavior under load.',
    ],
    recommendations: [
      `Review end-to-end write and read bottlenecks for ${problem.title}.`,
      'State concrete trade-offs when choosing databases, caches, and queues.',
    ],
    evidenceQuotes: candidateMsgs.slice(0, 3).map((m) => ({
      quote: String(m.text || '').slice(0, 120),
      context: 'Candidate turn',
    })),
  };
}
