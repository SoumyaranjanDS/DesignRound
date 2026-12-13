import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { getModel } from '../config/llm.js';

describe('API health and single-model LLM config', () => {
  it('GET /health returns ok and LLM metadata without secrets', async () => {
    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.service).toBe('api');
    expect(res.body.llm.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(res.body.llm.model).toBe('qwen/qwen3.8-27b');
    expect(JSON.stringify(res.body)).not.toContain('llmApiKey');
  });

  it('GET /api returns welcome message', async () => {
    const app = createApp();
    const res = await request(app).get('/api');

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('DesignRound API ready');
  });

  it('resolves both fast and smart tiers to the single configured Qwen model', () => {
    expect(getModel('fast')).toBe('qwen/qwen3.8-27b');
    expect(getModel('smart')).toBe('qwen/qwen3.8-27b');
  });
});
