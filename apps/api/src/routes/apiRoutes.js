import express from 'express';
import { z } from 'zod';
import { buildSessionLog, toPublicSessionView } from '../sessions/sessionStore.js';
import { runPreflightChecks } from '../utils/preflight.js';

const CreateSessionSchema = z.object({
  problemId: z.string().min(1).default('url-shortener'),
  durationMin: z.union([z.literal(30), z.literal(45), z.literal(60)]).default(45),
});

function readToken(req) {
  return req.get('x-session-token') || req.query.token || '';
}

export function createApiRouter({ problemBank, sessionStore }) {
  const router = express.Router();

  router.get('/problems', (_req, res) => {
    res.json({ problems: problemBank.listPublic() });
  });

  router.get('/preflight', async (_req, res, next) => {
    try {
      const report = await runPreflightChecks();
      return res.json(report);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/sessions', async (req, res, next) => {
    try {
      const parsed = CreateSessionSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid session request' });
      }

      const { problemId, durationMin } = parsed.data;
      if (problemId && !problemBank.getById(problemId)) {
        return res.status(404).json({ error: `Unknown problemId "${problemId}"` });
      }

      const { record, problem } = await sessionStore.createSession({ problemId, durationMin });
      return res.status(201).json({
        sessionId: record.sessionState.sessionId,
        sessionToken: record.sessionToken,
        session: toPublicSessionView(record, problem),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/sessions/:id', async (req, res, next) => {
    try {
      const check = await sessionStore.verifySession(req.params.id, readToken(req));
      if (!check.ok) {
        const status = check.reason === 'not_found' ? 404 : 401;
        return res.status(status).json({ error: 'Invalid or missing session credentials' });
      }

      return res.json({
        session: toPublicSessionView(check.record, check.problem),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/sessions/:id/end', async (req, res, next) => {
    try {
      const check = await sessionStore.endSession(req.params.id, readToken(req));
      if (!check.ok) {
        const status = check.reason === 'not_found' ? 404 : 401;
        return res.status(status).json({ error: 'Invalid or missing session credentials' });
      }

      return res.json({
        session: toPublicSessionView(check.record, check.problem),
        coverage: check.coverageSummary,
        detailedFeedback: check.detailedFeedback,
        sessionLog: check.sessionLog,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/sessions/:id/export', async (req, res, next) => {
    try {
      const check = await sessionStore.verifySession(req.params.id, readToken(req));
      if (!check.ok) {
        const status = check.reason === 'not_found' ? 404 : 401;
        return res.status(status).json({ error: 'Invalid or missing session credentials' });
      }
      const log = check.record.sessionLog || buildSessionLog(check.record);
      return res.json(log);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
