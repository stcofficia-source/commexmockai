const service = require('./presentation-coach.service');
const { runBillableAiOperation } = require('../../core/credit-billing.service');
const { createHash } = require('node:crypto');
const multer = require('multer');
const phpApiClient = require('../../core/php-api-client');
const { AppError, ValidationError } = require('../../core/errors');
const { jobs } = require('./presentation-coach.jobs');

const upload = multer({ storage: multer.memoryStorage(), limits: {
  fileSize: 25 * 1024 * 1024, files: 1, fields: 4, fieldSize: 5 * 1024 * 1024,
} }).single('file');
const userId = (req) => req.user?.id || req.user?.userId || req.user?.user_id;

function publicJob(job) {
  return { jobId: job.jobId, status: job.status, result: job.result, message: job.error, statusCode: job.statusCode };
}

async function saveAnalysis(authorization, file, slides, analysis) {
  const form = new FormData();
  form.append('file', new Blob([file.buffer], { type: file.mimetype }), file.originalname);
  form.append('title', analysis.feedback?.deckPlan?.presentationTitle || file.originalname.replace(/\.pptx$/i, ''));
  // Embedded media belongs to the original PPTX; persistence needs only slide metadata/text.
  form.append('slides', JSON.stringify(slides.map(({ imageUrl, ...slide }) => slide)));
  form.append('feedback', JSON.stringify(analysis.feedback));
  form.append('provider', analysis.provider || 'openai');
  form.append('model', analysis.model || '');
  try {
    const response = await phpApiClient.post('/v1/presentation-coach/analyses', form, {
      headers: { Authorization: authorization }, timeout: 60000,
    });
    if (response.data?.success === false || !response.data?.data?.analysisId) {
      throw new AppError(response.data?.message || 'The analyzed presentation could not be saved.', 502);
    }
    return response.data.data;
  } catch (error) {
    if (error.isOperational) throw error;
    throw new AppError(error.response?.data?.message || 'The analyzed presentation could not be saved. Please contact support before analyzing it again.', error.response?.status || 503);
  }
}

function startJob(req, res, next) {
  upload(req, res, async (uploadError) => {
    if (uploadError) return next(new ValidationError('Upload one PPTX smaller than 25 MB.'));
    try {
      if (!req.file?.buffer?.length || !/\.pptx$/i.test(req.file.originalname)) throw new ValidationError('Upload a PPTX presentation.');
      let slides;
      try { slides = JSON.parse(req.body?.slides || 'null'); } catch { throw new ValidationError('Invalid extracted slide data.'); }
      service.normalizeSlides(slides);
      const context = service.normalizeProjectContext(req.body?.projectContext);
      const authorization = req.headers.authorization;
      const file = req.file;
      const fingerprint = createHash('sha256').update(file.buffer).update(JSON.stringify(slides)).update(context).digest('hex');
      const job = await jobs.start({ userId: userId(req), requestId: req.body?.requestId, fingerprint,
        operation: async () => {
          const billed = await runBillableAiOperation({ authorization, serviceKey: 'presentation_coach',
            operation: () => service.analyze(slides, context) });
          return saveAnalysis(authorization, file, slides, billed.data);
        },
      });
      return res.status(202).json({ success: true, data: publicJob(job) });
    } catch (error) { return next(error); }
  });
}

async function getJob(req, res, next) {
  try {
    const job = await jobs.get(userId(req), req.params.jobId);
    return res.json({ success: true, data: publicJob(job) });
  } catch (error) { return next(error); }
}

async function analyze(req, res, next) {
  try {
    const billed = await runBillableAiOperation({
      authorization: req.headers.authorization,
      serviceKey: 'presentation_coach',
      operation: () => service.analyze(req.body?.slides, req.body?.projectContext),
    });
    res.json({ success: true, data: billed.data });
  } catch (error) {
    next(error);
  }
}

module.exports = { analyze, startJob, getJob };
