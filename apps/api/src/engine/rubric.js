import { PHASES } from '@designround/shared';

export const DEFAULT_PHASE_RUBRIC = {
  intro: [
    {
      id: 'restated_problem',
      description: 'Candidate restated the problem in their own words',
      required: true,
    },
  ],
  requirements: [
    {
      id: 'clarifying_questions',
      description: 'Asked at least 3 clarifying questions',
      required: true,
    },
    {
      id: 'functional_vs_nonfunctional',
      description: 'Separated functional vs non-functional requirements',
      required: true,
    },
    {
      id: 'scale_stated',
      description: 'Stated target scale (users, traffic, or latency)',
      required: true,
    },
    {
      id: 'out_of_scope_stated',
      description: 'Explicitly stated what is out of scope',
      required: false,
    },
  ],
  estimation: [
    {
      id: 'qps_derived',
      description: 'Derived QPS from active users or daily volume',
      required: true,
    },
    {
      id: 'read_write_split',
      description: 'Estimated read vs write ratio or peak factor',
      required: true,
    },
    {
      id: 'storage_estimate',
      description: 'Estimated storage over retention period',
      required: false,
    },
  ],
  api_data: [
    {
      id: 'core_endpoints',
      description: 'Defined core API endpoints or contracts',
      required: true,
    },
    {
      id: 'main_entities',
      description: 'Identified main data entities and keys',
      required: true,
    },
    {
      id: 'storage_choice_with_reason',
      description: 'Chose storage technology with a clear reason',
      required: false,
    },
  ],
  high_level: [
    {
      id: 'core_use_cases_traced',
      description: 'Traced each core use case end to end',
      required: true,
    },
    {
      id: 'requirements_mapped_to_components',
      description: 'Mapped requirements to diagram components',
      required: true,
    },
  ],
  deep_dive: [
    {
      id: 'deep_dive_tradeoffs',
      description: 'Explored 1-2 deep-dive areas beyond buzzwords with trade-offs',
      required: true,
    },
  ],
  failure: [
    {
      id: 'single_points_of_failure',
      description: 'Identified single points of failure',
      required: true,
    },
    {
      id: 'replication_or_failover',
      description: 'Proposed replication, partitioning, or failover strategy',
      required: true,
    },
    {
      id: 'monitoring',
      description: 'Mentioned metrics, alerting, or monitoring',
      required: false,
    },
  ],
  wrap_up: [
    {
      id: 'candidate_summary',
      description: 'Candidate summarized the design and known limitations',
      required: true,
    },
  ],
};

/**
 * Returns the ordered rubric definitions for each phase, applying problem overrides if present.
 */
export function getPhaseRubricItems(problem) {
  const result = {};
  for (const phase of PHASES) {
    const base = DEFAULT_PHASE_RUBRIC[phase] || [];
    const overrides = problem?.rubricOverrides?.[phase];
    if (Array.isArray(overrides) && overrides.length > 0) {
      result[phase] = overrides.map((desc, idx) => ({
        id: `${phase}_override_${idx + 1}`,
        description: desc,
        required: true,
      }));
    } else {
      result[phase] = base;
    }
  }
  return result;
}

/**
 * Initializes server-side rubric tracking map:
 * { [itemId]: { status: 'missing' | 'partial' | 'covered', covered: false, askCount: 0, needsWork: false, gap: null } }
 */
export function buildSessionRubric(problem) {
  const byPhase = getPhaseRubricItems(problem);
  const rubric = {};
  for (const phase of PHASES) {
    for (const item of byPhase[phase]) {
      rubric[item.id] = {
        status: 'missing',
        covered: false,
        askCount: 0,
        needsWork: false,
        gap: null,
      };
    }
  }
  return rubric;
}

export function markRubricItemState(
  sessionState,
  itemId,
  { status = 'covered', quote = '', gap = null, t = Date.now() } = {}
) {
  const existing = sessionState.rubric?.[itemId];
  if (!existing) return;
  if (existing.covered && status !== 'covered') return;

  sessionState.rubric[itemId] = {
    ...existing,
    status,
    covered: status === 'covered',
    needsWork: status === 'covered' ? false : existing.needsWork || false,
    quote: quote || existing.quote || '',
    gap: status === 'covered' ? null : gap || existing.gap || null,
    t,
  };
}

export function getMissingItemsForPhase(
  sessionState,
  phase,
  problem,
  { includeOptional = true, includeExhausted = false } = {}
) {
  const byPhase = getPhaseRubricItems(problem);
  const items = byPhase[phase] || [];
  const filtered = items.filter((item) => {
    const entry = sessionState.rubric[item.id];
    if (entry?.covered || entry?.status === 'covered') return false;
    if (!includeExhausted && (entry?.needsWork || (entry?.askCount || 0) >= 2)) return false;
    if (!includeOptional && item.required === false) return false;
    return true;
  });

  // Prioritize 'partial' items (probe specific gap) over 'missing', and required over optional
  return filtered.sort((a, b) => {
    const aPartial = sessionState.rubric[a.id]?.status === 'partial' ? 0 : 1;
    const bPartial = sessionState.rubric[b.id]?.status === 'partial' ? 0 : 1;
    if (aPartial !== bPartial) return aPartial - bPartial;
    const aReq = a.required === false ? 1 : 0;
    const bReq = b.required === false ? 1 : 0;
    return aReq - bReq;
  });
}

export function isPhaseComplete(sessionState, phase, problem) {
  const byPhase = getPhaseRubricItems(problem);
  const items = byPhase[phase] || [];
  return items.every((item) => {
    if (item.required === false) return true;
    const entry = sessionState.rubric[item.id];
    return Boolean(entry?.covered || entry?.status === 'covered' || entry?.needsWork);
  });
}

/**
 * Computes arithmetic checklist coverage scores (1-4 scale) from quote-verified rubric items.
 */
export function computeRubricCoverage(sessionState, problem) {
  const byPhase = getPhaseRubricItems(problem);
  const phaseScores = {};
  let totalItems = 0;
  let totalCovered = 0;

  for (const phase of PHASES) {
    const items = byPhase[phase] || [];
    const coveredCount = items.filter((it) => sessionState.rubric[it.id]?.covered).length;
    totalItems += items.length;
    totalCovered += coveredCount;

    const ratio = items.length > 0 ? coveredCount / items.length : 1;
    const score = Math.min(4, Math.max(1, Math.round(1 + ratio * 3)));
    phaseScores[phase] = {
      covered: coveredCount,
      total: items.length,
      ratio: Number(ratio.toFixed(2)),
      score,
    };
  }

  return {
    totalCovered,
    totalItems,
    overallRatio: totalItems > 0 ? Number((totalCovered / totalItems).toFixed(2)) : 1,
    phaseScores,
  };
}

export const computeDeterministicCoverage = computeRubricCoverage;
