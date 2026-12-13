import { z } from 'zod';
import { PHASES } from './constants.js';

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  label: z.string(),
});

export const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().nullable(),
  to: z.string().nullable(),
  label: z.string().optional(),
});

export const GraphSchema = z.object({
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  notes: z.array(z.string()),
});

export const ChangeOpSchema = z.object({
  op: z.enum(['add', 'remove', 'update']),
  elementId: z.string().min(1),
  kind: z.string().min(1),
  label: z.string(),
  t: z.number(),
  lifetimeMs: z.number().optional(),
  speechNearby: z.boolean().optional(),
});

export const DiagramCommitSchema = z.object({
  type: z.literal('diagram_commit'),
  t: z.number(),
  graph: GraphSchema,
  netDiff: z.object({
    added: z.array(z.string()),
    removed: z.array(z.string()),
    updated: z.array(z.string()),
  }),
  revisions: z.array(
    z.object({
      replaced: z.string(),
      with: z.string(),
      afterMs: z.number(),
    })
  ),
  archivedAttempt: GraphSchema.optional(),
});

export const CursorDwellSchema = z.object({
  type: z.literal('cursor_dwell'),
  elementId: z.string().nullable(),
  x: z.number(),
  y: z.number(),
  startT: z.number(),
  endT: z.number(),
});

export const SpeechWordSchema = z.object({
  w: z.string(),
  start: z.number(),
  end: z.number(),
});

export const SpeechSegmentSchema = z.object({
  type: z.literal('speech_final'),
  text: z.string(),
  words: z.array(SpeechWordSchema),
  startT: z.number(),
  endT: z.number(),
});

export const UserTextSchema = z.object({
  type: z.literal('user_text'),
  text: z.string().min(1),
  t: z.number(),
});

export const PhaseSchema = z.enum(PHASES);

export const ProblemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  level: z.enum(['beginner', 'intermediate', 'advanced']),
  prompt: z.string().min(1),
  coreConcepts: z.array(z.string()),
  hiddenRequirements: z.array(z.string()),
  expectedScale: z.record(z.string(), z.string()),
  expectedComponents: z.array(z.string()),
  deepDiveOptions: z.array(z.string()),
  probes: z.array(z.string()),
  curveballs: z.array(z.string()),
  commonMistakes: z.array(z.string()),
  rubricOverrides: z.record(z.string(), z.array(z.string())).optional(),
});

export const DirectiveSchema = z.object({
  intent: z.enum([
    'nudge_silence',
    'probe_error',
    'answer_question',
    'transition_phase',
    'ask_missing_rubric',
    'ask_pending_probe',
    'backchannel',
  ]),
  targetItem: z.string().optional(),
  constraints: z.array(z.string()).default([]),
});

export const SocketPayloads = {
  sessionJoin: z.object({
    sessionId: z.string().min(1),
    sessionToken: z.string().min(16),
  }),
  diagramCommit: DiagramCommitSchema,
  changeBatch: z.object({
    ops: z.array(ChangeOpSchema).max(500),
  }),
  cursorDwell: CursorDwellSchema,
  userText: UserTextSchema,
  audioTurn: z.object({
    turnId: z.string().min(1).max(120).optional(),
    audioBase64: z.string().min(1),
    mimeType: z.string().default('audio/wav'),
    startT: z.number(),
    endT: z.number(),
    lastDrawT: z.number().optional(),
  }),
  bargeIn: z.object({
    t: z.number(),
  }),
  sessionPause: z.object({ sessionId: z.string().min(1) }),
  sessionResume: z.object({ sessionId: z.string().min(1) }),
  sessionEnd: z.object({ sessionId: z.string().min(1) }),
};
