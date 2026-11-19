const db = require('../config/db');
const asyncHandler = require('../middlewares/asyncHandler');
const ApiError = require('../utils/ApiError');
const sendData = require('../utils/sendData');
const {
    requireTeamOwner,
    requireTeamLeagueMember
} = require('../services/authorizationService');

const addToRoster = asyncHandler(async(req, res) => {
    const {player_id} = req.body;
    const userId = req.user?.id;

    if (!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const teamIdNum = parseInt(req.params.teamId, 10);
    const playerIdNum = parseInt(player_id, 10);

    if (isNaN(teamIdNum) || isNaN(playerIdNum)) {
        throw ApiError.badRequest('Valid team ID and player_id are required.');
    }

    const team = await requireTeamOwner(teamIdNum, userId);
    const leagueId = Number(team.league_id);

    const playerResult = await db.query(
        `SELECT 1 FROM fantasy_players WHERE id = $1 AND league_id = $2;`,
        [playerIdNum, leagueId]
    );
    if (playerResult.rowCount === 0) {
        throw ApiError.notFound('Player not found in this league.');
    }
    const playerCheckQuery = `
        SELECT r.id 
        FROM rosters r
        JOIN fantasy_teams ft ON r.fantasy_team_id = ft.id
        WHERE r.player_id = $1 AND ft.league_id = $2;
    `;
    const playerCheck = await db.query(playerCheckQuery, [playerIdNum, leagueId]);

    if (playerCheck.rows.length > 0) {
        throw ApiError.conflict('This player has already been drafted by a team in this league.');
    }


    const insertQuery = `
    INSERT INTO rosters (fantasy_team_id, player_id)
    VALUES ($1, $2)
    RETURNING id, fantasy_team_id, player_id, is_starter;
    `;

    const { rows } = await db.query(insertQuery, [teamIdNum, playerIdNum]);

    sendData(res, 201, {
        message: 'Player added to roster!',
        roster: rows[0]
    });
});

const getFantasyTeamRoster = asyncHandler(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const teamIdNum = parseInt(req.params.teamId, 10);
    if (isNaN(teamIdNum)) {
        throw ApiError.badRequest('Valid team ID is required.');
    }

    await requireTeamLeagueMember(teamIdNum, userId);

    const getQuery = `
        SELECT 
            p.id AS id,
            p.league_id AS league_id,
            p.original_player_id AS original_player_id,
            p.shirt_number AS shirt_number,
            p.player_name AS player_name,
            p.image_url AS image_url,
            p.dob AS dob,
            p.nationality AS nationality,
            p.position AS position,
            p.sport_class AS sport_class,
            p.gender AS gender,
            p.bonus AS bonus,
            p.team_id AS real_team_id,
            r.is_starter AS is_starter,
            r.id as roster_id
        FROM rosters r
        JOIN fantasy_players p ON r.player_id = p.id
        WHERE r.fantasy_team_id = $1
        ORDER BY r.is_starter DESC, p.player_name ASC;
    `;

    const { rows } = await db.query(getQuery, [teamIdNum]);
    return sendData(res, 200, rows);
});

const saveRoster = asyncHandler(async(req, res) => {
    const userId = req.user?.id;
    if (!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }
    
    const rosterList = req.body;
    if (!Array.isArray(rosterList) || rosterList.length === 0) {
        throw ApiError.badRequest('Roster list cannot be empty.');
    }

    const teamIdNum = parseInt(req.params.teamId, 10);
    if (isNaN(teamIdNum)) {
        throw ApiError.badRequest('Invalid fantasy team ID.');
    }

    const client = await db.connect();

    try {
        await client.query('BEGIN');

        await requireTeamOwner(teamIdNum, userId, client);

        const ids = [];
        const isStarters = [];
        const playerIds = [];

        for (const player of rosterList) {
            ids.push(player.roster_id);
            isStarters.push(Boolean(player.is_starter));
            playerIds.push(player.player_id);
        }

        const starterPlayerIds = rosterList.filter(p => p.is_starter).map(p => p.player_id);
        if(starterPlayerIds.length > 5) {
            throw ApiError.badRequest('Cannot have more than 5 players in your starting lineup');
        }
        if(starterPlayerIds.length > 0){
            const classficationQuery = `
                SELECT COALESCE(SUM(sport_class), 0.0) AS total_class
                FROM fantasy_players
                WHERE id = ANY($1::int[]);
            `;

            const {rows: sumRows} = await client.query(classficationQuery, [starterPlayerIds]);
            const lineupSum = parseFloat(sumRows[0].total_class);

            if(lineupSum > 14.5) {
                throw ApiError.badRequest(`Starting Lineup total class (${lineupSum}) cannot exceed 14.5 points.`);
            }
        }

        const bulkUpdateQuery = `
            UPDATE rosters AS r
            SET is_starter = u.is_starter
            FROM (
                SELECT 
                    UNNEST($1::int[]) AS id,
                    UNNEST($2::boolean[]) AS is_starter,
                    UNNEST($3::int[]) AS player_id
            ) AS u
            WHERE r.id = u.id 
              AND r.fantasy_team_id = $4 
              AND r.player_id = u.player_id;
        `;

        await client.query(bulkUpdateQuery, [ids, isStarters, playerIds, teamIdNum]);

        const getQuery = `
        SELECT 
            p.id AS id,
            p.league_id AS league_id,
            p.original_player_id AS original_player_id,
            p.shirt_number AS shirt_number,
            p.player_name AS player_name,
            p.image_url AS image_url,
            p.dob AS dob,
            p.nationality AS nationality,
            p.position AS position,
            p.sport_class AS sport_class,
            p.gender AS gender,
            p.bonus AS bonus,
            p.team_id AS real_team_id,
            r.is_starter AS is_starter,
            r.id as roster_id
        FROM rosters r
        JOIN fantasy_players p ON r.player_id = p.id
        WHERE r.fantasy_team_id = $1
        ORDER BY r.is_starter DESC, p.player_name ASC;
        `;

        const { rows } = await client.query(getQuery, [teamIdNum]);
        await client.query('COMMIT');
        return sendData(res, 200, rows);
    } catch(error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
});

const getWeeklyLineup = asyncHandler(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) {
        throw ApiError.unauthorized('User ID is required.');
    }

    const teamIdNum = parseInt(req.params.teamId, 10);
    if (isNaN(teamIdNum)) {
        throw ApiError.badRequest('Valid team ID is required.');
    }

    const week = parseInt(req.query.week, 10);
    if (isNaN(week)) {
        throw ApiError.badRequest('Valid week number is required.');
    }

    await requireTeamLeagueMember(teamIdNum, userId);

    const weekCheck = await db.query(`
        SELECT id FROM game_weeks
        WHERE week_number = $1;
    `, [week]);

    if (weekCheck.rows.length === 0) {
        throw ApiError.notFound('Game week not found.');
    }

    const gameWeekId = weekCheck.rows[0].id;

    const getQuery = `
        SELECT 
            p.id AS id,
            p.league_id AS league_id,
            p.original_player_id AS original_player_id,
            p.shirt_number AS shirt_number,
            p.player_name AS player_name,
            p.image_url AS image_url,
            p.dob AS dob,
            p.nationality AS nationality,
            p.position AS position,
            p.sport_class AS sport_class,
            p.gender AS gender,
            p.bonus AS bonus,
            p.team_id AS real_team_id,
            wl.is_starter AS is_starter,
            wl.id as roster_id
        FROM weekly_lineups wl
        JOIN fantasy_players p ON wl.player_id = p.id
        WHERE wl.fantasy_team_id = $1 AND wl.game_week_id = $2
        ORDER BY wl.is_starter DESC, p.player_name ASC;
    `;

    const { rows } = await db.query(getQuery, [teamIdNum, gameWeekId]);
    return sendData(res, 200, rows);
});

module.exports = {
    addToRoster,
    getFantasyTeamRoster,
    saveRoster,
    getWeeklyLineup,

}