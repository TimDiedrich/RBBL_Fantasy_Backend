const db  = require('../config/db');
const ApiError = require('../utils/ApiError');
const {
    requireLeagueMember,
    requireLeagueCommissioner
} = require('./authorizationService');
const { LEAGUE_DRAFT_STATUSES, DRAFT_ROOM_STATUSES } = require('../constants/draftStatuses');
const {
    requirePositiveInteger,
    acknowledgeSuccess,
    sendSocketError
} = require('../utils/socketResponse');

//active Node.js timers: { [leagueId]; TimeoutObject }
const activeTimers = {};

/**
 * Main Service Object
 */
const draftService = {

    /**
     * Start or resume a draft session and set the initial timer
     */
    async startDraft(leagueId, io, { scheduledOnly = false } = {}) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');

            // Get draft room & settings
            const roomRes = await client.query(
                `SELECT dr.*, ls.max_roster_size
                FROM draft_rooms dr
                JOIN league_settings ls ON dr.league_id = ls.league_id
                WHERE dr.league_id = $1
                FOR UPDATE OF dr`,
            [leagueId]
        );

        if (!roomRes.rows.length) {
            throw ApiError.notFound('Draft room not found.');
        }

        const room = roomRes.rows[0];

        if (scheduledOnly) {
            const scheduledTime = room.scheduled_for ? new Date(room.scheduled_for).getTime() : NaN;
            if (
                room.status !== DRAFT_ROOM_STATUSES.SCHEDULED
                || !Number.isFinite(scheduledTime)
                || scheduledTime > Date.now()
            ) {
                await client.query('COMMIT');
                return null;
            }
        } else if (
            room.status === DRAFT_ROOM_STATUSES.IN_PROGRESS
            || room.status === DRAFT_ROOM_STATUSES.COMPLETED
        ) {
            throw ApiError.conflict('Draft has already started or completed.');
        }

        // Get draft order
        const orderRes = await client.query(
            `SELECT fantasy_team_id, draft_position
            FROM draft_order
            WHERE league_id = $1
            ORDER BY draft_position ASC`,
            [leagueId]
        );

        if(!orderRes.rows.length) {
            throw ApiError.conflict('Draft order has not been generated for this league.');
        }

        const draftOrder = orderRes.rows;
        const totalTeams = draftOrder.length;

        // Determine active team for Pick #1 (Snake Logic)
        const firstTeamId = getTeamIdForPick(1, totalTeams, draftOrder);

        // Calculate deadline
        const timePerPickSec = room.time_per_pick_seconds || 30;
        const pickDeadline = new Date(Date.now() + timePerPickSec * 1000);

        // Update room state
        await client.query(
            `UPDATE draft_rooms
            SET status = $1,
                current_round = 1,
                current_pick_number = 1,
                current_fantasy_team_id = $2,
                pick_deadline = $3,
                started_at = CURRENT_TIMESTAMP
            WHERE league_id = $4`,
            [DRAFT_ROOM_STATUSES.IN_PROGRESS, firstTeamId, pickDeadline, leagueId]
        );

        await client.query(
            `UPDATE fantasy_leagues
            SET draft_status = $1
            WHERE id = $2`,
            [LEAGUE_DRAFT_STATUSES.DRAFTING, leagueId]
        );

        await client.query('COMMIT');

        const firstTeamEligibleClasses = await getEligibleClassesForTeam(client, firstTeamId, room.max_roster_size || 10);

        // Broadcast start event & start server timeer
        const startedPayload = {
            leagueId,
            serverTime: new Date().toISOString(),
            round: 1,
            pickNumber: 1,
            fantasyTeamId: firstTeamId,
            pickDeadline: pickDeadline.toISOString(),
            timePerPickSeconds: timePerPickSec,
            secondsRemaining: timePerPickSec,
            eligibleSportClasses: firstTeamEligibleClasses
        };

        if(io) {
            io.to(`draft_${leagueId}`).emit('draft:started', startedPayload);
        }

        this.setTurnTimer(leagueId, pickDeadline, io);
        return startedPayload;
        } catch(err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    },

    /**
     * Start scheduled drafts whose scheduled time has arrived.
     */
    async startScheduledDrafts(io) {
        const dueDrafts = await db.query(
            `SELECT league_id AS "leagueId"
            FROM draft_rooms
            WHERE status = $1
              AND scheduled_for <= CURRENT_TIMESTAMP
            ORDER BY scheduled_for ASC`,
            [DRAFT_ROOM_STATUSES.SCHEDULED]
        );

        for (const draft of dueDrafts.rows) {
            try {
                await this.startDraft(Number(draft.leagueId), io, { scheduledOnly: true });
            } catch (error) {
                console.error(`[Draft Scheduler] Failed to start scheduled draft for league ${draft.leagueId}:`, error);
            }
        }
    },

    /**
     * Process a manual or auto pick using PostgreSQL transactions
     */
    async processPick({ leagueId, userId, fantasyPlayerId, isAutoPick = false, io}){
        const client = await db.connect();

        try { 
            await client.query('BEGIN')

            const roomRes = await client.query(
                `SELECT dr.*, ls.max_roster_size
                FROM draft_rooms dr
                JOIN league_settings ls ON dr.league_id = ls.league_id
                WHERE dr.league_id = $1 FOR UPDATE`,
                [leagueId]
            );

            const room = roomRes.rows[0];
            if (!room || room.status !== DRAFT_ROOM_STATUSES.IN_PROGRESS) {
                throw ApiError.conflict('Draft is not active.');
            }

            if(!isAutoPick) {
                const teamRes = await client.query(
                    `
                    SELECT id, team_name FROM fantasy_teams
                    WHERE league_id = $1 AND user_id = $2`,
                    [leagueId, userId]
                );
                if (!teamRes.rows.length) {
                    throw ApiError.forbidden('You do not have a team in this league.');
                }

                if (Number(teamRes.rows[0].id) !== Number(room.current_fantasy_team_id)) {
                    throw ApiError.forbidden('It is not your turn to pick.');
                }
            }

            const activeTeamId = room.current_fantasy_team_id;
            const activeTeamRes = await client.query(
                `SELECT id, team_name FROM fantasy_teams
                WHERE league_id = $1 AND id = $2`,
                [leagueId, activeTeamId]
            );

            // Validate player availability
            const playerRes = await client.query(
                `SELECT * FROM fantasy_players
                WHERE id = $1 AND league_id = $2 FOR UPDATE`,
                [fantasyPlayerId, leagueId]
            );

            if(!playerRes.rows.length){
                throw ApiError.notFound('Player not found in this league.');
            }

            const player = playerRes.rows[0];
            if(player.is_drafted) {
                throw ApiError.conflict(`${player.player_name} has already been drafted.`);
            }

            // Record pick in draft_picks
            await client.query(`
                INSERT INTO draft_picks (league_id, round, pick_number, fantasy_team_id, fantasy_player_id, picked_at, is_auto_pick)
                VALUES($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, $6)`,
                [leagueId, room.current_round, room.current_pick_number, activeTeamId, fantasyPlayerId, isAutoPick]
            );

            // Update fantasy_players table
            await client.query(`
                UPDATE fantasy_players
                SET is_drafted = TRUE,
                drafted_by_team_id = $1
                WHERE id = $2`,
                [activeTeamId, fantasyPlayerId]
            );

            await client.query(`
                INSERT INTO rosters(fantasy_team_id, player_id, is_starter)
                VALUES ($1, $2, FALSE)`,
                [activeTeamId, fantasyPlayerId]
            );

            // Calculate total picks & next round/pick
            const orderRes = await client.query(
                `SELECT fantasy_team_id, draft_position
                FROM draft_order WHERE league_id = $1`,
                [leagueId]
            );

            const draftOrder = orderRes.rows;
            const totalTeams = draftOrder.length;
            const maxRosterSize = room.max_roster_size || 10;
            const totalPossiblePicks = totalTeams * maxRosterSize;

            const nextPickNumber = room.current_pick_number + 1;

            // clear turn timer
            this.clearTurnTimer(leagueId);

            // Check if draft is completed
            if(nextPickNumber > totalPossiblePicks) {
                await client.query(
                    `
                    UPDATE draft_rooms
                    SET status = $1,
                    completed_at = CURRENT_TIMESTAMP
                    WHERE league_id =$2`,
                    [DRAFT_ROOM_STATUSES.COMPLETED, leagueId]
                );

                await client.query(`
                    UPDATE fantasy_leagues
                    SET draft_status = $1
                    WHERE id = $2`,
                    [LEAGUE_DRAFT_STATUSES.POSTDRAFT, leagueId]
                );

                await setUpWeeklyLineup(client, leagueId);

                await generateLeagueSchedule(client, leagueId);

                await client.query('COMMIT');

                const payload = {
                    leagueId,
                    pick: {
                        round: room.current_round,
                        pickNumber: room.current_pick_number,
                        fantasyTeamId: activeTeamId,
                        fantasyTeamName: activeTeamRes.rows[0].team_name,
                        fantasyPlayerId: fantasyPlayerId,
                        playerName: player.player_name,
                        sportClass: parseFloat(player.sport_class),
                        bonus: parseFloat(player.bonus),
                        isAutoPick
                    }, 
                    status: 'COMPLETED'
                };

                if (io) {
                    io.to(`draft_${leagueId}`).emit('draft:pick_made', payload);
                    io.to(`draft_${leagueId}`).emit('draft:completed', {
                        leagueId,
                        message: 'The draft has ended!'
                    });
                }

                return payload;
            }

            // Calculate next turn using Snake Logic
            const nextRound = Math.ceil(nextPickNumber / totalTeams);
            const nextTeamId = getTeamIdForPick(nextPickNumber, totalTeams, draftOrder);

            const timePerPickSec = room.time_per_pick_seconds || 30;
            const nextDeadline = new Date(Date.now() + timePerPickSec * 1000);

            // Update draft room for next turn
            await client.query(
                `UPDATE draft_rooms 
                 SET current_round = $1,
                     current_pick_number = $2,
                     current_fantasy_team_id = $3,
                     pick_deadline = $4
                 WHERE league_id = $5`,
                [nextRound, nextPickNumber, nextTeamId, nextDeadline, leagueId]
            );

            await client.query('COMMIT');

            const nextTeamEligibleClasses = await getEligibleClassesForTeam(client, nextTeamId, maxRosterSize);
            
            const pickPayload = {
                leagueId,
                pick: {
                    round: room.current_round,
                    pickNumber: room.current_pick_number,
                    fantasyTeamId: activeTeamId,
                    fantasyTeamName: activeTeamRes.rows[0].team_name,
                    fantasyPlayerId: fantasyPlayerId,
                    playerName: player.player_name,
                    sportClass: parseFloat(player.sport_class),
                    bonus: parseFloat(player.bonus),
                    isAutoPick
                },
                nextTurn: {
                    round: nextRound,
                    pickNumber: nextPickNumber,
                    serverTime: new Date().toISOString(),
                    fantasyTeamId: nextTeamId,
                    pickDeadline: nextDeadline.toISOString(),
                    timePerPickSeconds: timePerPickSec,
                    secondsRemaining: timePerPickSec,
                    eligibleSportClasses: nextTeamEligibleClasses
                }
            };

            // Broadcast pick details and schedule next turn timer
            if (io) {
                io.to(`draft_${leagueId}`).emit('draft:pick_made', pickPayload);
            }
            this.setTurnTimer(leagueId, nextDeadline, io);

            return pickPayload;

        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    },

    /**
     * Set active turn timer in server memory
     */
    setTurnTimer(leagueId, dealine, io) {
        this.clearTurnTimer(leagueId);

        const delay = Math.max(0, new Date(dealine).getTime() - Date.now());
        activeTimers[leagueId] = setTimeout(async () => {
            console.log(`[Draft Timer] Deadline for league ${leagueId}. Triggering auto-pick...`);
            try {
                await this.executeAutoPick(leagueId, io);
            } catch (err) {
                console.error(`[Draft Timer Error] Failed to auto-pick for league ${leagueId}:`, err.message);
            }
        }, delay);
    },

    /**
     * Clear active turn timer
     */
    clearTurnTimer(leagueId) {
        if (activeTimers[leagueId]) {
            clearTimeout(activeTimers[leagueId]);
            delete activeTimers[leagueId];
        }
    },

    /**
     * Automatically picks a random player from queue
     */
    async executeAutoPick(leagueId, io) {
        const client = await db.connect();
        try{
            const roomRes = await client.query(
                `SELECT current_fantasy_team_id FROM draft_rooms WHERE league_id = $1 AND status = $2`,
                [leagueId, DRAFT_ROOM_STATUSES.IN_PROGRESS]
            );

            if (!roomRes.rows.length) return;
            const activeTeamId = roomRes.rows[0].current_fantasy_team_id;

            // 1. Check draft_queues for top priority un-drafted player
            const queueRes = await client.query(
                `SELECT dq.fantasy_player_id 
                 FROM draft_queues dq
                 JOIN fantasy_players fp ON dq.fantasy_player_id = fp.id
                 WHERE dq.fantasy_team_id = $1 AND fp.is_drafted = FALSE
                 ORDER BY dq.priority ASC LIMIT 1`,
                [activeTeamId]
            );

            let chosenPlayerId;

            if(queueRes.rows.length > 0) {
                chosenPlayerId = queueRes.rows[0].fantasy_player_id;
            } else {
                const topPlayerRes = await client.query(
                    `SELECT id FROM fantasy_players 
                     WHERE league_id = $1 AND is_drafted = FALSE AND is_active = TRUE
                     ORDER BY RANDOM() LIMIT 1`,
                    [leagueId]
                );

                if (!topPlayerRes.rows.length) {
                    console.error(`[Draft Error] No available players left to auto-pick in league ${leagueId}`);
                    return;
                }
                chosenPlayerId = topPlayerRes.rows[0].id;
            }
            // Execute auto pick
            await this.processPick({
                leagueId,
                userId: null,
                fantasyPlayerId: chosenPlayerId,
                isAutoPick: true,
                io
            });
        } catch (err) {
            console.error(`[Draft AutoPick Error] Failed for league ${leagueId}:`, err.message);
        } finally {
            client.release();
        }
    },

    
};

/**
 * Retrieves the complete draft room state for a league:
 * 1. Current turn / draft status
 * 2. Available (undrafted) players
 */
async function getDraftRoomState(leagueId, io) {
    const client = await db.connect();
    try {
        let roomRes;
        let draftInfo;

        while (true) {
            const draftQuery = `
                SELECT 
                    dr.league_id AS "leagueId",
                    dr.status AS "status",
                    dr.scheduled_for AS "scheduledFor",
                    dr.current_round AS "currentRound",
                    dr.current_pick_number AS "currentPickNumber",
                    dr.current_fantasy_team_id AS "currentFantasyTeamId",
                    dr.pick_deadline AS "pickDeadline",
                    dr.time_per_pick_seconds AS "timePerPickSeconds",
                    t.team_name AS "currentTeamName"
                FROM draft_rooms dr
                LEFT JOIN fantasy_teams t ON dr.current_fantasy_team_id = t.id
                WHERE dr.league_id = $1;
                `;

            roomRes = await client.query(draftQuery, [leagueId]);
            draftInfo = roomRes.rows[0];

            if (!draftInfo || draftInfo.status !== DRAFT_ROOM_STATUSES.IN_PROGRESS || !draftInfo.pickDeadline) {
                break;
            }

            const deadlineTime = new Date(draftInfo.pickDeadline).getTime();
            const now = Date.now();

            if (deadlineTime <= now) {
                console.log(`[Draft Recovery] Expired turn detected during room state fetch for league ${leagueId}. Auto-picking...`);
                // Release client temporarily or run process/autoPick using client? 
                // Since executeAutoPick creates its own connection, we can call it directly:
                await draftService.executeAutoPick(leagueId, io);
                continue; // Re-fetch room state for the new turn
            }
            break;
        }

        if (!draftInfo) {
            draftInfo = {
                status: DRAFT_ROOM_STATUSES.NOT_STARTED,
                scheduledFor: null,
                currentRound: 1,
                currentPickNumber: 1,
                currentFantasyTeamId: null,
                currentTeamName: null,
                pickDeadline: null,
                timePerPickSeconds: 30,
                max_roster_size: 10
            };
        }

        // Ensure server-side timer is active if in progress
        if (draftInfo.status === DRAFT_ROOM_STATUSES.IN_PROGRESS && draftInfo.pickDeadline && !activeTimers[leagueId]) {
            draftService.setTurnTimer(leagueId, draftInfo.pickDeadline, io);
        }

        let eligibleClasses = [1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5];
        if (draftInfo.status === DRAFT_ROOM_STATUSES.IN_PROGRESS && draftInfo.currentFantasyTeamId) {
            eligibleClasses = await getEligibleClassesForTeam(
                client,
                draftInfo.currentFantasyTeamId,
                draftInfo.max_roster_size || 10 // Default max roster size; could be fetched from league settings if needed
            );
        }

        const playersQuery = `
            SELECT 
                p.id AS id,
                p.player_name AS "playerName",
                p.sport_class AS "sportClass",
                p.bonus AS "bonus",
                p.position AS position,
                p.is_drafted AS "isDrafted"
            FROM fantasy_players p
            WHERE p.league_id = $1
              AND p.is_drafted = FALSE
              AND p.id NOT IN (
                SELECT dp.fantasy_player_id
                FROM draft_picks dp
                WHERE dp.league_id = $1
                  AND dp.fantasy_player_id IS NOT NULL
            )
            ORDER BY p.sport_class DESC, p.player_name ASC;
        `;

        const playersResult = await db.query(playersQuery, [leagueId]);

        let secondsRemaining = 30;
        const timePerPickSec = draftInfo.timePerPickSeconds || 30;

        // Self-heal missing deadline if draft is active
        if (draftInfo.status === DRAFT_ROOM_STATUSES.IN_PROGRESS) {
            if (!draftInfo.pickDeadline) {
                const newDeadline = new Date(Date.now() + timePerPickSec * 1000);
                await client.query(
                    `UPDATE draft_rooms SET pick_deadline = $1 WHERE league_id = $2`,
                    [newDeadline, leagueId]
                );
                draftInfo.pickDeadline = newDeadline;
                secondsRemaining = timePerPickSec;
                console.log(`[Draft Recovery] Self-healed missing pick_deadline for league ${leagueId}`);
            } else {
                const deadlineTime = new Date(draftInfo.pickDeadline).getTime();
                secondsRemaining = Math.max(0, Math.floor((deadlineTime - Date.now()) / 1000));
                if (secondsRemaining > timePerPickSec) secondsRemaining = timePerPickSec;
            }
        }

        return {
            leagueId: Number(leagueId),
            serverTime: new Date().toISOString(),
            status: draftInfo.status,
            scheduledFor: draftInfo.scheduledFor,
            currentTurn: {
                round: draftInfo.currentRound,
                pickNumber: draftInfo.currentPickNumber,
                fantasyTeamId: draftInfo.currentFantasyTeamId ? Number(draftInfo.currentFantasyTeamId) : null,
                teamName: draftInfo.currentTeamName,
                pickDeadline: draftInfo.pickDeadline ? new Date(draftInfo.pickDeadline).toISOString() : null,
                timePerPickSeconds: timePerPickSec,
                secondsRemaining: secondsRemaining,
                eligibleSportClasses: eligibleClasses
            },
            availablePlayers: playersResult.rows.map(player => ({
                id: String(player.id),
                name: player.playerName,
                sportClass: parseFloat(player.sportClass),
                bonus: parseFloat(player.bonus),
                position: player.position,
                isDrafted: false
            }))
        };
    } catch (error) {
        console.error(`[DraftService] Failed to fetch room state for league ${leagueId}`, error);
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Helper to calculate fantasy_team_id for any given overall pick under Snake Draft
 */
function getTeamIdForPick(pickNumber, totalTeams, draftOrder) {
    const round = Math.ceil(pickNumber / totalTeams);
    const pickInRound = (pickNumber - 1) % totalTeams;

    let positionIndex;
    if (round % 2 === 1) {
        // odd round
        positionIndex = pickInRound;
    } else {
        // even round
        positionIndex = totalTeams - 1 - pickInRound;
    }
    return draftOrder[positionIndex].fantasy_team_id;
}


/**
 * Computes allowed sport_class values for a given team based on current roster limits.
 */
async function getEligibleClassesForTeam(client, fantasyTeamId, maxRosterSize = 10) {
    const res = await client.query(
        `
        WITH current_roster AS (
            SELECT fp.sport_class
            FROM rosters r
            JOIN fantasy_players fp ON r.player_id = fp.id
            WHERE r.fantasy_team_id = $1
        ),
        counts AS (
            SELECT 
                COUNT(*) AS total_count,
                COUNT(*) FILTER (WHERE sport_class IN (4.0, 4.5)) AS tier_high,
                COUNT(*) FILTER (WHERE sport_class IN (3.0, 3.5)) AS tier_mid_high,
                COUNT(*) FILTER (WHERE sport_class IN (2.0, 2.5)) AS tier_mid_low,
                COUNT(*) FILTER (WHERE sport_class <= 1.5)        AS tier_low
            FROM current_roster
        )
        SELECT 
            total_count,
            tier_high, tier_mid_high, tier_mid_low, tier_low,
            GREATEST(0, 1 - tier_high)     AS need_high,
            GREATEST(0, 2 - tier_mid_high) AS need_mid_high,
            GREATEST(0, 1 - tier_mid_low)  AS need_mid_low,
            GREATEST(0, 2 - tier_low)      AS need_low
        FROM counts
        `,
        [fantasyTeamId]
    );

    const stats = res.rows[0];
    const remainingSlots = maxRosterSize - parseInt(stats.total_count, 10);
    const needHigh = parseInt(stats.need_high, 10);
    const needMidHigh = parseInt(stats.need_mid_high, 10);
    const needMidLow = parseInt(stats.need_mid_low, 10);
    const needLow = parseInt(stats.need_low, 10);

    const totalMinimumsNeeded = needHigh + needMidHigh + needMidLow + needLow;

    // Tiers mapping
    const tiers = [
        { name: 'high', values: [4.0, 4.5], count: parseInt(stats.tier_high, 10), max: 4, need: needHigh },
        { name: 'midHigh', values: [3.0, 3.5], count: parseInt(stats.tier_mid_high, 10), max: 4, need: needMidHigh },
        { name: 'midLow', values: [2.0, 2.5], count: parseInt(stats.tier_mid_low, 10), max: 2, need: needMidLow },
        { name: 'low', values: [1.0, 1.5], count: parseInt(stats.tier_low, 10), max: 3, need: needLow } // Covers 1.5 or lower
    ];

    const eligibleClasses = [];

    // Force strict selection if remaining slots match total minimums needed
    const strictMode = remainingSlots <= totalMinimumsNeeded && totalMinimumsNeeded > 0;

    for (const tier of tiers) {
        // Skip if max cap reached
        if (tier.count >= tier.max) continue;

        // In strict mode, only allow tiers that still have unmet minimums
        if (strictMode && tier.need <= 0) continue;

        eligibleClasses.push(...tier.values);
    }

    return eligibleClasses;
}

async function setUpWeeklyLineup(client, leagueId) {

    const result = await client.query(
        `
        INSERT INTO weekly_lineups (fantasy_team_id, player_id, game_week_id, is_starter)
        SELECT r.fantasy_team_id, r.player_id, gw.id, r.is_starter
        FROM rosters r
        JOIN fantasy_teams ft ON ft.id = r.fantasy_team_id
        CROSS JOIN game_weeks gw
        WHERE ft.league_id = $1
          AND gw.end_date > CURRENT_TIMESTAMP
          AND gw.is_bye_week = FALSE
        ON CONFLICT (fantasy_team_id, player_id, game_week_id) DO NOTHING
        `,
        [leagueId]
    );
    return { created: result.rowCount };
}


/**
 * 
 * @param {*} client 
 * @param {*} leagueId 
 * @returns 
 */
async function generateLeagueSchedule(client, leagueId) {
    // Idempotency: don't generate twice
    const existing = await client.query(
        `SELECT 1 FROM matchups WHERE league_id = $1 LIMIT 1`,
        [leagueId]
    );
    if (existing.rows.length > 0) {
        return { created: 0 } // TODO format properly
    };

    const teamsRes = await client.query(
        `SELECT id FROM fantasy_teams WHERE league_id = $1 ORDER BY id`,
        [leagueId]
    );
    const teamIds = shuffle(teamsRes.rows.map(r => r.id));
    if (teamIds.length < 2) {
        throw new ApiError.badRequest('At least 2 teams are required to generate a schedule.');
    }

    // ASSUMPTION: game_weeks has start_date; "remaining" = hasn't started yet
    const weeksRes = await client.query(
        `SELECT id FROM game_weeks
         WHERE start_date > CURRENT_TIMESTAMP
         ORDER BY start_date`
    );
    const weekIds = weeksRes.rows.map(r => r.id);
    if (weekIds.length === 0) {
        throw new ApiError.badRequest('No remaining game weeks to schedule');
    }

    const rounds = buildRoundRobin(teamIds);
    const weekCol = [], homeCol = [], awayCol = [];

    weekIds.forEach((weekId, i) => {
        const round = rounds[i % rounds.length];
        // On each repeat of the full cycle, swap home/away
        const flip = Math.floor(i / rounds.length) % 2 === 1;
        for (const [a, b] of round) {
            weekCol.push(weekId);
            homeCol.push(flip ? b : a);
            awayCol.push(flip ? a : b);
        }
    });

    await client.query(
        `INSERT INTO matchups (league_id, game_week_id, home_team_id, away_team_id)
         SELECT $1, w, h, a
         FROM unnest($2::int[], $3::int[], $4::int[]) AS t(w, h, a)`,
        [leagueId, weekCol, homeCol, awayCol]
    );

    return { created: weekCol.length }; // TODO format properly
}

/**
 * Socket.io Event Handler Regstraton
 * Export this function directly satisfies server.js -> draftService(io, socket)
 */
module.exports = function handleDraftSockets(io, socket) {
    socket.on('draft:join_room', async (payload, acknowledge) => {
        try {
            const leagueId = requirePositiveInteger(payload?.leagueId, 'leagueId');

            await requireLeagueMember(leagueId, socket.user.userId);


            const roomState = await getDraftRoomState(leagueId, io);

            await socket.join(`draft_${leagueId}`);
            console.log(`User ${socket.user.userId} joined room draft_${leagueId}`);

            socket.emit('draft:room_state', roomState);
            acknowledgeSuccess(acknowledge, roomState);
        } catch (err) {
            sendSocketError(socket, acknowledge, err);
        }
    });

    socket.on('draft:leave_room', async (payload, acknowledge) => {
        try {
            const leagueId = requirePositiveInteger(payload?.leagueId, 'leagueId');
            await socket.leave(`draft_${leagueId}`);
            console.log(`User ${socket.user.userId} left room draft_${leagueId}`);
            acknowledgeSuccess(acknowledge, { leagueId });
        } catch (err) {
            sendSocketError(socket, acknowledge, err);
        }
    });

    socket.on('draft:make_pick', async (payload, acknowledge) => {
        try {
            const leagueId = requirePositiveInteger(payload?.leagueId, 'leagueId');
            const fantasyPlayerId = requirePositiveInteger(payload?.fantasyPlayerId, 'fantasyPlayerId');
            const result = await draftService.processPick({
                leagueId,
                userId: socket.user.userId,
                fantasyPlayerId,
                isAutoPick: false,
                io
            });

            socket.emit('draft:pick_success', result);
            acknowledgeSuccess(acknowledge, result);
        } catch (err) {
            sendSocketError(socket, acknowledge, err);
        }
    });

    socket.on('draft:start', async (payload, acknowledge) => {
        try {
            const leagueId = requirePositiveInteger(payload?.leagueId, 'leagueId');

            await requireLeagueCommissioner(leagueId, socket.user.userId);
            const result = await draftService.startDraft(leagueId, io);
            acknowledgeSuccess(acknowledge, result);
        } catch (err) {
            sendSocketError(socket, acknowledge, err);
        }
    });
};



/**
 * Generates or replaces the draft order for a given league.
 * @param {Object} dbClient - An active pg database client (for transaction support)
 * @param {number} leagueId - The ID of the fantasy league
 * @param {boolean} [randomize=true] - Whether to shuffle the team order
 */
const generateDraftOrder = async (dbClient, leagueId, scheduledFor, randomize = true) => {
    // 1. Fetch all fantasy teams registered in this league
    const teamsQuery = `
        SELECT id FROM fantasy_teams 
        WHERE league_id = $1 
        ORDER BY created_at ASC;
    `;
    const { rows: teams } = await dbClient.query(teamsQuery, [leagueId]);

    if (teams.length < 2) {
        throw ApiError.badRequest('At least 2 teams are required in the league to schedule a draft.');
    }

    // 2. Shuffle team order (Fisher-Yates) if randomize is true
    let teamList = [...teams];
    if (randomize) {
        for (let i = teamList.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [teamList[i], teamList[j]] = [teamList[j], teamList[i]];
        }
    }

    // 3. Clear existing draft order (if rescheduling)
    await dbClient.query('DELETE FROM draft_order WHERE league_id = $1;', [leagueId]);

    // 4. Construct bulk insert values
    const insertValues = [];
    const queryParams = [];
    let paramIndex = 1;

    teamList.forEach((team, index) => {
        const draftPosition = index + 1;
        insertValues.push(`($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2})`);
        queryParams.push(leagueId, team.id, draftPosition);
        paramIndex += 3;
    });

    const set_draft_room_scheduled_query = `
        INSERT INTO draft_rooms (league_id, status, scheduled_for)
        VALUES ($1, $2, $3)
        ON CONFLICT (league_id) DO UPDATE
            SET
                status = $2,
                scheduled_for = $3,
                updated_at = CURRENT_TIMESTAMP;
    `;

    await dbClient.query(set_draft_room_scheduled_query, [
        leagueId,
        DRAFT_ROOM_STATUSES.SCHEDULED,
        scheduledFor
    ]);

    const insertQuery = `
        INSERT INTO draft_order (league_id, fantasy_team_id, draft_position)
        VALUES ${insertValues.join(', ')}
        RETURNING id, league_id AS "leagueId", fantasy_team_id AS "fantasyTeamId", draft_position AS "draftPosition";
    `;

    const { rows: insertedOrder } = await dbClient.query(insertQuery, queryParams);

    return insertedOrder;
};

function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// Circle method: returns an array of rounds, each a list of [teamA, teamB]
function buildRoundRobin(teamIds) {
    const teams = [...teamIds];
    if (teams.length % 2 === 1) teams.push(null); // null = bye
    const n = teams.length;
    const rounds = [];

    for (let r = 0; r < n - 1; r++) {
        const round = [];
        for (let i = 0; i < n / 2; i++) {
            const a = teams[i];
            const b = teams[n - 1 - i];
            if (a !== null && b !== null) {
                round.push(r % 2 === 0 ? [a, b] : [b, a]); // vary home/away
            }
        }
        rounds.push(round);
        teams.splice(1, 0, teams.pop()); // keep teams[0] fixed, rotate the rest
    }
    return rounds;
}

module.exports.generateDraftOrder = generateDraftOrder;
module.exports.service = draftService;