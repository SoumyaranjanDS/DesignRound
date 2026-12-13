import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProblemSchema } from '@designround/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROBLEMS_DIR = path.resolve(__dirname, '../../../../content/problems');

/**
 * Strips server-only fields (hiddenRequirements, rubricOverrides, probes, etc.)
 * before sending a problem to the browser.
 */
export function toPublicProblem(problem) {
  return {
    id: problem.id,
    title: problem.title,
    level: problem.level,
    prompt: problem.prompt,
  };
}

/**
 * Loads and Zod-validates all problem JSON files from content/problems.
 * Fails fast on startup if any problem file is invalid.
 */
export function loadProblemBank(problemsDir = DEFAULT_PROBLEMS_DIR) {
  const files = fs
    .readdirSync(problemsDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const byId = new Map();
  const all = [];

  for (const file of files) {
    const fullPath = path.join(problemsDir, file);
    const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const parsed = ProblemSchema.parse(raw);

    if (byId.has(parsed.id)) {
      throw new Error(`Duplicate problem id "${parsed.id}" in ${file}`);
    }
    byId.set(parsed.id, parsed);
    all.push(parsed);
  }

  return {
    listAll: () => all,
    listPublic: () => all.map(toPublicProblem),
    getById: (id) => byId.get(id) || null,
  };
}
