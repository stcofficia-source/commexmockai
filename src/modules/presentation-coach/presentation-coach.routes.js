const express = require('express');
const controller = require('./presentation-coach.controller');

const router = express.Router();
router.post('/analyze', controller.analyze);
router.post('/jobs', controller.startJob);
router.get('/jobs/:jobId', controller.getJob);

module.exports = router;
