const { createHash } = require('node:crypto');
const { getRedis } = require('../../config/redis');
const { AppError } = require('../../core/errors');
const logger = require('../../core/logger');

const TTL_SECONDS = 3600;
const MAX_RUNTIME_MS = 15 * 60 * 1000;
const STALE_MS = 90000;

class PresentationJobs {
  constructor({ redis = getRedis, now = Date.now, schedule = setImmediate, log = logger } = {}) {
    this.redis = redis;
    this.now = now;
    this.schedule = schedule;
    this.log = log;
    this.running = new Set();
  }

  async write(job) {
    await this.redis().set(`presentation:job:${job.jobId}`, JSON.stringify(job), 'EX', TTL_SECONDS);
  }

  async release(job) {
    const key = `presentation:active:${job.userId}`;
    const redis = this.redis();
    if (typeof redis.eval === 'function') {
      await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, key, job.jobId);
    } else if (await redis.get(key) === job.jobId) {
      await redis.del(key);
    }
  }

  async get(userId, jobId) {
    if (!/^[a-f0-9]{64}$/.test(String(jobId))) throw new AppError('Presentation analysis not found.', 404);
    const raw = await this.redis().get(`presentation:job:${jobId}`);
    const job = raw ? JSON.parse(raw) : null;
    if (!job || job.userId !== String(userId)) throw new AppError('Presentation analysis not found.', 404);
    if (job.status === 'running' && (this.now() - job.updatedAt > STALE_MS || this.now() - job.startedAt > MAX_RUNTIME_MS)) {
      job.status = 'error';
      job.error = 'The analysis was interrupted. Please upload your presentation again.';
      job.statusCode = 503;
      await this.write(job);
      await this.release(job);
    }
    return job;
  }

  async start({ userId, requestId, fingerprint, operation }) {
    if (!userId || !/^[a-zA-Z0-9-]{16,80}$/.test(String(requestId))) {
      throw new AppError('A valid presentation request ID is required.', 400);
    }
    const jobId = createHash('sha256').update(`${userId}:${requestId}`).digest('hex');
    const redis = this.redis();
    const existing = await redis.get(`presentation:job:${jobId}`);
    if (existing) {
      const job = await this.get(userId, jobId);
      if (job.fingerprint !== fingerprint) throw new AppError('This request belongs to a different presentation.', 409);
      return job;
    }
    if (this.running.size >= 6) throw new AppError('Presentation analysis is busy. Please try again shortly.', 429);
    const reserved = await redis.set(`presentation:active:${userId}`, jobId, 'EX', Math.ceil(MAX_RUNTIME_MS / 1000), 'NX');
    if (!reserved) throw new AppError('A presentation analysis is already running for your account.', 409);
    const job = { jobId, userId: String(userId), fingerprint, status: 'running', startedAt: this.now(), updatedAt: this.now() };
    try {
      await this.write(job);
    } catch (error) {
      await this.release(job);
      throw error;
    }
    this.running.add(jobId);
    this.schedule(() => void this.execute(job, operation));
    return job;
  }

  async execute(job, operation) {
    const heartbeat = setInterval(() => {
      job.updatedAt = this.now();
      void this.write(job).catch(() => {});
    }, 30000);
    heartbeat.unref?.();
    try {
      job.result = await operation();
      job.status = 'complete';
    } catch (error) {
      job.status = 'error';
      job.error = error.isOperational ? error.message : 'The presentation analysis could not be completed. Please try again.';
      job.statusCode = error.statusCode || 503;
      this.log.error({ jobId: job.jobId, statusCode: job.statusCode, message: error.message }, 'Presentation analysis failed');
    } finally {
      clearInterval(heartbeat);
      this.running.delete(job.jobId);
      job.updatedAt = this.now();
      try {
        await this.write(job);
        await this.release(job);
      } catch (error) {
        this.log.error({ jobId: job.jobId, message: error.message }, 'Presentation result persistence failed');
      }
    }
  }
}

module.exports = { PresentationJobs, jobs: new PresentationJobs() };
