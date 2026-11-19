const db = require('../config/db');
const asyncHandler = require('../middlewares/asyncHandler');
const ApiError = require('../utils/ApiError');
const sendData = require('../utils/sendData');

const getSeasonWeeks = asyncHandler(async(req, res) => {

    const userId = req.user?.id;
    if (!userId) {
        throw ApiError.unauthorized('User ID is required');
    }

    const season = req.params.season?.trim();
    if (isNaN(season)) {
        throw ApiError.badRequest('Valid season is required.');
    }

    const { rows } = await db.query(`
        SELECT
            id,
            week_number,
            start_date,
            end_date,
            is_bye_week,
            season
        FROM game_weeks
        WHERE season = $1
        ORDER BY week_number ASC;
    `, [season]);

    if (rows.length === 0) {
        throw ApiError.notFound('Season not found');
    }

    return sendData(res, 200, rows);
});

module.exports = {
    getSeasonWeeks
}