export const SCRATCH_MS = 5000;
export const REVISION_WINDOW_MS = 30000;
export const SPEECH_WINDOW_MS = 3000;

export const DWELL_MIN_MS = 500;
export const DWELL_HESITATION_MS = 20000;
export const DWELL_CHANGE_COOLDOWN_MS = 4000;
export const HESITATION_PROBE_COOLDOWN_MS = 180000;
export const DEBOUNCE_COMMIT_MS = 2000;
export const BULK_CLEAR_THRESHOLD = 0.6;

export const PHASES = [
  'intro',
  'requirements',
  'estimation',
  'api_data',
  'high_level',
  'deep_dive',
  'failure',
  'wrap_up',
];

export const PHASE_BUDGET_PCT = {
  intro: 0.04,
  requirements: 0.14,
  estimation: 0.1,
  api_data: 0.1,
  high_level: 0.22,
  deep_dive: 0.26,
  failure: 0.1,
  wrap_up: 0.04,
};

export const DEICTIC_WORDS = ['this', 'that', 'these', 'those', 'here', 'there', 'it', 'over here'];
