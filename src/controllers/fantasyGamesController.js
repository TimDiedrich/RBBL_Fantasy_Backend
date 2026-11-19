const db = require('../config/db');
const asyncHandler = require('../middlewares/asyncHandler');
const ApiError = require('../utils/ApiError');
const { getWeekDateRange } = require('../utils/dateHelpers');
const sendData = require('../utils/sendData');

const getFantasyGameByIdDetailed = asyncHandler(async(req, res) => {

    const userId = req.user?.id;
    if(!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const gameId = parseInt(req.params.matchId, 10);
    console.log('Fetching detailed fantasy game info for gameId:', gameId, 'and userId:', userId);
    if (isNaN(gameId)) {
        throw ApiError.badRequest('Invalid game ID.');
    }

    const gameQuery = `
        SELECT
            m.id,
            m.league_id AS "leagueId",
            m.game_week_id AS "gameWeekId",
            m.home_team_id AS "homeTeamId",
            m.away_team_id AS "awayTeamId",
            home_team.team_name AS "homeTeamName",
            away_team.team_name AS "awayTeamName",
            m.home_score::float AS "homeScore",
            m.away_score::float AS "awayScore"
            -- gw.start_date AS "weekStartDate"   -- adjust to your game_weeks columns
        FROM matchups m
        JOIN game_weeks gw ON gw.id = m.game_week_id
        JOIN fantasy_teams home_team ON home_team.id = m.home_team_id
        JOIN fantasy_teams away_team ON away_team.id = m.away_team_id
        WHERE m.id = $1;
    `;

    const lineupQuery = `
        SELECT
            wl.id AS "weeklyLineupId",
            wl.fantasy_team_id AS "fantasyTeamId",
            wl.player_id AS "playerId",
            wl.is_starter AS "isStarter",
            p.player_name AS "playerName",
            p.sport_class AS "sportClass",
            p.bonus AS "bonus"   -- if you join players
        FROM matchups m
        JOIN weekly_lineups wl
          ON wl.game_week_id = m.game_week_id
         AND wl.fantasy_team_id IN (m.home_team_id, m.away_team_id)
        JOIN fantasy_players p ON p.id = wl.player_id
        WHERE m.id = $1
        ORDER BY wl.fantasy_team_id, wl.is_starter DESC;
    `;

    const [gameRes, lineupRes] = await Promise.all([
        db.query(gameQuery, [gameId]),
        db.query(lineupQuery, [gameId])
    ]);

    const game = gameRes.rows[0];
    if (!game) {
        throw ApiError.notFound('Game not found.');
    }
    const lineup = { home: [], away: [] };
    for (const row of lineupRes.rows) {
        (row.fantasyTeamId === game.homeTeamId ? lineup.home : lineup.away).push(row);
    }


    sendData(res, 200, { game, homeLineup: lineup.home, awayLineup: lineup.away });
});

const getCurrentFantasyGameId = asyncHandler(async(req, res) => {
    const userId = req.user?.id;
    if(!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const leagueId = parseInt(req.query.league_id, 10);
    console.log('Fetching current fantasy game ID for userId:', userId, 'and leagueId:', leagueId);

    if (isNaN(leagueId)) {
        throw ApiError.badRequest('Invalid league ID.');
    }
    
    const { rows } = await db.query(
        `
        SELECT m.id AS "id",
            gw.week_number AS "weekNumber",
            gw.start_date AS "weekStartDate",
            (NOW() >= gw.start_date) AS "isCurrent"
        FROM matchups m
        JOIN game_weeks gw ON gw.id = m.game_week_id
        JOIN fantasy_teams ft ON ft.id IN (m.home_team_id, m.away_team_id)
        WHERE m.league_id = $1
        AND ft.league_id = $1
        AND ft.user_id = $2
        AND gw.end_date > NOW()
        ORDER BY gw.start_date ASC
        LIMIT 1;
        `,
        [leagueId, userId]
    );

    const game = rows[0];
    return sendData(res, 200, {
        id: game?.id ?? null,
        weekNumber: game?.weekNumber ?? null,
        isCurrent: game?.isCurrent ?? false
    });
});


const getMatchesByWeek = asyncHandler(async(req, res) => {
    const userId = req.user?.id;
    if(!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const week = parseInt(req.params.week, 10);
    if (isNaN(week)) {
        throw ApiError.badRequest('Invalid week.');
    }

    const leagueId = parseInt(req.params.leagueId, 10);
    if (isNaN(leagueId)) {
        throw ApiError.badRequest('Invalid league ID.');
    }

    const getQuery = `
        SELECT
            mu.id,
            mu.league_id,
            mu.game_week_id,
            home_team.team_name AS "homeTeamName",
            away_team.team_name AS "awayTeamName",
            home_team_id,
            away_team_id,
            home_score AS "homeTeamScore",
            away_score AS "awayTeamScore"
            FROM matchups mu
        
        JOIN game_weeks gw ON mu.game_week_id = gw.id
        JOIN fantasy_teams home_team ON mu.home_team_id = home_team.id
        JOIN fantasy_teams away_team ON mu.away_team_id = away_team.id
        WHERE mu.league_id = $1 AND mu.game_week_id = $2
        ORDER BY mu.id ASC;
    `;

    const { rows } = await db.query(getQuery, [leagueId, week]);

    return sendData(res, 200, rows);
});

module.exports = {
    getFantasyGameByIdDetailed,
    getCurrentFantasyGameId,
    getMatchesByWeek
}