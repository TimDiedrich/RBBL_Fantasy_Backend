const express = require('express');
const router = express.Router();

const { getSeasonWeeks } = require('../controllers/seasonController');

const authenticateToken = require('../middlewares/authenticate');

router.get('/:season/weeks', authenticateToken, getSeasonWeeks);

module.exports = router;