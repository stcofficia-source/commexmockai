const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const errors = require('../src/core/errors');

function load(file, imports, globals = {}) {
  const sandbox = { module: { exports: {} }, require: (id) => {
    if (id.startsWith('node:')) return require(id);
    if (Object.hasOwn(imports, id)) return imports[id];
    throw new Error(`Unexpected import: ${id}`);
  }, setInterval, clearInterval, setImmediate, ...globals };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}
function jobFixture() {
  const data = new Map();
  const scheduled = [];
  let now = 1000;
  const redis = {
    async get(key) { return data.get(key) || null; },
    async set(key, value, ...options) {
      if (options.includes('NX') && data.has(key)) return null;
      data.set(key, value); return 'OK';
    },
    async del(key) { data.delete(key); },
  };
  const log = { error() {} };
  const { PresentationJobs } = load('src/modules/presentation-coach/presentation-coach.jobs.js', {
    '../../config/redis': { getRedis: () => redis }, '../../core/errors': errors, '../../core/logger': log,
  });
  const jobs = new PresentationJobs({ redis: () => redis, now: () => now, schedule: (fn) => scheduled.push(fn), log });
  return { jobs, data, scheduled, advance: (ms) => { now += ms; } };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('job acknowledgement precedes model work; duplicate upload cannot bill twice; status is owner-scoped', async () => {
  const { jobs, data, scheduled } = jobFixture();
  let calls = 0;
  let finish;
  const input = { userId: 42, requestId: 'request-1234567890', fingerprint: 'deck-a', operation: () => {
    calls++; return new Promise((resolve) => { finish = resolve; });
  } };
  const started = await jobs.start(input);
  assert.equal(started.status, 'running');
  assert.equal(calls, 0);
  assert.equal((await jobs.start(input)).jobId, started.jobId);
  assert.equal(scheduled.length, 1);
  await assert.rejects(jobs.start({ ...input, fingerprint: 'deck-b' }), (error) => error.statusCode === 409);
  await assert.rejects(jobs.start({ ...input, requestId: 'another-1234567890' }), (error) => error.statusCode === 409);
  await assert.rejects(jobs.get(99, started.jobId), (error) => error.statusCode === 404);
  assert.equal(data.get(`presentation:job:${started.jobId}`).includes('authorization'), false);
  scheduled.shift()();
  await tick();
  assert.equal(calls, 1);
  assert.equal((await jobs.get(42, started.jobId)).status, 'running');
  finish({ analysisId: 'saved-report' });
  await tick();
  const complete = await jobs.get(42, started.jobId);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.result.analysisId, 'saved-report');
  assert.equal(data.has('presentation:active:42'), false);
  assert.equal((await jobs.start(input)).status, 'complete');
  assert.equal(calls, 1);
});

test('failed and interrupted jobs become explicit errors rather than restarting billable work', async () => {
  const { jobs, scheduled, advance, data } = jobFixture();
  const job = await jobs.start({ userId: 1, requestId: 'request-1234567890', fingerprint: 'deck', operation: async () => {
    throw new errors.AppError('Insufficient credits.', 402);
  } });
  scheduled.shift()(); await tick();
  const failed = await jobs.get(1, job.jobId);
  assert.equal(failed.statusCode, 402);
  assert.equal(failed.error, 'Insufficient credits.');
  const interrupted = await jobs.start({ userId: 1, requestId: 'request-1234567891', fingerprint: 'deck', operation: async () => {} });
  advance(91000);
  assert.equal((await jobs.get(1, interrupted.jobId)).status, 'error');
  assert.equal(data.has('presentation:active:1'), false);
  await assert.rejects(jobs.get(1, '../another-user'), (error) => error.statusCode === 404);
});

function modelService(provider) {
  return load('src/modules/presentation-coach/presentation-coach.service.js', {
    '../../core/openai-client': { createChatCompletion: provider },
    '../../config/env': { OPENAI_API_KEY: 'test-only', OPENAI_PRESENTATION_MODEL: 'test-model', OPENAI_PRESENTATION_MAX_OUTPUT_TOKENS: 16000 },
    '../../core/errors': errors, '../../core/ai-usage-cost.service': { captureOpenAiUsage() {} },
  });
}
const slides = (count) => Array.from({ length: count }, (_, i) => ({ number: i + 1, title: `Slide ${i + 1}`, text: `Evidence ${i + 1}` }));
function completion(request) {
  if (request.responseFormat.json_schema.name === 'presentation_deck_overview') {
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'Whole deck overview', overallScore: 76, deckPlan: {} }) } }] };
  }
  const text = request.messages[1].content[0].text;
  const numbers = [...text.matchAll(/SLIDE (\d+):/g)].map((match) => Number(match[1]));
  return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'Batch review', slides: numbers.map((number) => ({ number, score: number, title: 'Reviewed title' })) }) } }] };
}

test('large decks are reviewed in bounded batches with a real deck overview and original slide numbers', async () => {
  const requests = [];
  let active = 0;
  let maxActive = 0;
  const service = modelService(async (request) => {
    requests.push(request); active++; maxActive = Math.max(maxActive, active);
    await tick(); active--;
    return completion(request);
  });
  const result = await service.analyze(slides(50));
  assert.equal(requests.length, 8); // Seven slide batches and one overview.
  assert.equal(maxActive, 2);
  assert.equal(result.feedback.slides.length, 50);
  assert.equal(result.feedback.slides[49].number, 50);
  assert.equal(result.feedback.slides[49].title, 'Slide 50');
  assert.equal(result.feedback.summary, 'Whole deck overview');
  assert.ok(requests.every((request) => request.maxRetries === 0));
});

test('provider errors wait for in-flight calls so billing captures all usage; no fabricated slide feedback', async () => {
  let calls = 0;
  let settled = false;
  const service = modelService(async (request) => {
    const index = calls++;
    if (index === 0) throw new errors.AIServiceError('Provider unavailable');
    await tick(); settled = true; return completion(request);
  });
  await assert.rejects(service.analyze(slides(24)), /Provider unavailable/);
  assert.equal(settled, true);
  assert.equal(calls, 2);
  const incomplete = modelService(async () => ({ choices: [{ message: { content: '{"slides":[]}' } }] }));
  await assert.rejects(incomplete.analyze(slides(1)), /incomplete slide review/);
  const truncated = modelService(async () => ({ choices: [{ finish_reason: 'length' }] }));
  await assert.rejects(truncated.analyze(slides(1)), /output limit/);
  await assert.rejects(incomplete.analyze([{ number: 1 }, { number: 1 }]), /unique/);
});

test('controller job performs billable analysis and PHP persistence once, independently of the HTTP request', async () => {
  const { jobs, scheduled } = jobFixture();
  const saved = [];
  let modelCalls = 0;
  let saveError = false;
  const controller = load('src/modules/presentation-coach/presentation-coach.controller.js', {
    './presentation-coach.service': { normalizeSlides() {}, normalizeProjectContext: (v) => v || '', analyze: async () => {
      modelCalls++; return { feedback: { deckPlan: { presentationTitle: 'Saved deck' } }, provider: 'openai', model: 'test' };
    } },
    '../../core/credit-billing.service': { runBillableAiOperation: async ({ operation }) => ({ data: await operation() }) },
    multer: Object.assign(() => ({ single: () => (req, res, callback) => callback() }), { memoryStorage: () => ({}) }),
    '../../core/php-api-client': { post: async (url, body, options) => {
      if (saveError) throw { response: { status: 503, data: { message: 'Storage unavailable' } } };
      saved.push({ url, body, options }); return { data: { success: true, data: { analysisId: 'persisted' } } };
    } },
    '../../core/errors': errors, './presentation-coach.jobs': { jobs },
  }, { FormData, Blob });
  const req = { user: { id: 7 }, headers: { authorization: 'Bearer test-only' },
    body: { requestId: 'request-1234567890', slides: JSON.stringify([{ number: 1, imageUrl: 'large-asset', text: 'Evidence' }]) },
    file: { buffer: Buffer.from('test-pptx'), mimetype: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', originalname: 'deck.pptx' } };
  let resolve;
  const response = new Promise((done) => { resolve = done; });
  const res = { status(code) { this.code = code; return this; }, json(payload) { resolve({ code: this.code, payload }); } };
  controller.startJob(req, res, (error) => { throw error; });
  const acknowledgement = await response;
  assert.equal(acknowledgement.code, 202);
  assert.equal(modelCalls, 0);
  scheduled.shift()();
  for (let attempt = 0; attempt < 10 && (await jobs.get(7, acknowledgement.payload.data.jobId)).status === 'running'; attempt++) await tick();
  const job = await jobs.get(7, acknowledgement.payload.data.jobId);
  assert.equal(job.result.analysisId, 'persisted');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].url, '/v1/presentation-coach/analyses');
  assert.equal(saved[0].options.headers.Authorization, 'Bearer test-only');
  assert.equal(JSON.parse(saved[0].body.get('slides'))[0].imageUrl, undefined);
  assert.equal(saved[0].body.get('file').name, 'deck.pptx');
  saveError = true;
  req.body.requestId = 'request-1234567891';
  const failedResponse = new Promise((done) => { resolve = done; });
  controller.startJob(req, res, (error) => { throw error; });
  const failedStart = await failedResponse;
  scheduled.shift()();
  for (let attempt = 0; attempt < 10 && (await jobs.get(7, failedStart.payload.data.jobId)).status === 'running'; attempt++) await tick();
  const failed = await jobs.get(7, failedStart.payload.data.jobId);
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'Storage unavailable');
  assert.equal(failed.result, undefined);
  assert.equal(modelCalls, 2);
});
