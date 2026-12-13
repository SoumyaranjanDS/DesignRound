import { PHASES } from '@designround/shared';

export const DEFAULT_PHASE_RUBRIC = {
  intro: [
    { id: 'restated_problem', description: 'Candidate restated the problem in their own words' },
  ],
  requirements: [
    { id: 'clarifying_questions', description: 'Asked at least 3 clarifying questions' },
    {
      id: 'functional_vs_nonfunctional',
      description: 'Separated functional vs non-functional requirements',
    },
    { id: 'scale_stated', description: 'Stated target scale (users, traffic, or latency)' },
    { id: 'out_of_scope_stated', description: 'Explicitly stated what is out of scope' },
  ],
  estimation: [
    { id: 'qps_derived', description: 'Derived QPS from active users or daily volume' },
    { id: 'read_write_split', description: 'Estimated read vs write ratio or peak factor' },
    { id: 'storage_estimate', description: 'Estimated storage over retention period' },
  ],
  api_data: [
    { id: 'core_endpoints', description: 'Defined core API endpoints or contracts' },
    { id: 'main_entities', description: 'Identified main data entities and keys' },
    {
      id: 'storage_choice_with_reason',
      description: 'Chose storage technology with a clear reason',
    },
  ],
  high_level: [
    { id: 'core_use_cases_traced', description: 'Traced each core use case end to end' },
    {
      id: 'requirements_mapped_to_components',
      description: 'Mapped requirements to diagram components',
    },
  ],
  deep_dive: [
    {
      id: 'deep_dive_tradeoffs',
      description: 'Explored 1-2 deep-dive areas beyond buzzwords with trade-offs',
    },
  ],
  failure: [
    { id: 'single_points_of_failure', description: 'Identified single points of failure' },
    {
      id: 'replication_or_failover',
      description: 'Proposed replication, partitioning, or failover strategy',
    },
    { id: 'monitoring', description: 'Mentioned metrics, alerting, or monitoring' },
  ],
  wrap_up: [
    {
      id: 'candidate_summary',
      description: 'Candidate summarized the design and known limitations',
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
      }));
    } else {
      result[phase] = base;
    }
  }
  return result;
}

/**
 * Initializes server-side rubric tracking map:
 * { [itemId]: { covered: false } }
 */
export function buildSessionRubric(problem) {
  const byPhase = getPhaseRubricItems(problem);
  const rubric = {};
  for (const phase of PHASES) {
    for (const item of byPhase[phase]) {
      rubric[item.id] = { covered: false };
    }
  }
  return rubric;
}

export function getMissingItemsForPhase(sessionState, phase, problem) {
  const byPhase = getPhaseRubricItems(problem);
  const items = byPhase[phase] || [];
  return items.filter((item) => !sessionState.rubric[item.id]?.covered);
}

export function isPhaseComplete(sessionState, phase, problem) {
  return getMissingItemsForPhase(sessionState, phase, problem).length === 0;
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
