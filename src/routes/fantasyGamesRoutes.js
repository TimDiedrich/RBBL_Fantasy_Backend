const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/authenticate');

const { getFantasyGameByIdDetailed, getCurrentFantasyGameId, getMatchesByWeek } = require('../controllers/fantasyGamesController');



/**
 * @swagger
 * /fantasy-games/current:
 */
router.get('/current', authenticateToken, getCurrentFantasyGameId);


router.get('/matches/:leagueId/:week', authenticateToken, getMatchesByWeek);

/**
 * @swagger
 * /fantasy-games/{gameId}:
 */
router.get('/:matchId', authenticateToken, getFantasyGameByIdDetailed);



module.exports = router;