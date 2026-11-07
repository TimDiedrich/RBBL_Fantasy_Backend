jest.mock('../config/db', () => ({
    query: jest.fn(),
    connect: jest.fn()
}));

jest.mock('node-cron', () => ({
    schedule: jest.fn()
}));

const db = require('../config/db');
const cron = require('node-cron');
const draftSockets = require('../services/draftService');
const draftService = draftSockets.service;
const { startCronJobs } = require('../jobs/scheduler');

describe('Scheduled draft startup', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    it('starts each draft returned as due by the database', async () => {
        db.query.mockResolvedValue({
            rows: [{ leagueId: 12 }, { leagueId: 34 }]
        });
        const startDraft = jest.spyOn(draftService, 'startDraft').mockResolvedValue({});
        const io = { to: jest.fn() };

        await draftService.startScheduledDrafts(io);

        expect(db.query).toHaveBeenCalledWith(
            expect.stringContaining('scheduled_for <= CURRENT_TIMESTAMP'),
            ['SCHEDULED']
        );
        expect(startDraft).toHaveBeenNthCalledWith(1, 12, io, { scheduledOnly: true });
        expect(startDraft).toHaveBeenNthCalledWith(2, 34, io, { scheduledOnly: true });
    });

    it('continues checking other due drafts if one start fails', async () => {
        db.query.mockResolvedValue({
            rows: [{ leagueId: 12 }, { leagueId: 34 }]
        });
        const startDraft = jest.spyOn(draftService, 'startDraft')
            .mockRejectedValueOnce(new Error('start failed'))
            .mockResolvedValueOnce({});
        const logError = jest.spyOn(console, 'error').mockImplementation(() => {});

        await draftService.startScheduledDrafts({});

        expect(startDraft).toHaveBeenCalledTimes(2);
        expect(logError).toHaveBeenCalledWith(
            '[Draft Scheduler] Failed to start scheduled draft for league 12:',
            expect.any(Error)
        );
    });

    it('checks drafts on startup and every ten seconds', async () => {
        const io = { to: jest.fn() };
        const startScheduledDrafts = jest.spyOn(draftService, 'startScheduledDrafts').mockResolvedValue();
        let scheduledCheck;
        cron.schedule.mockImplementation((expression, callback) => {
            if (expression === '*/10 * * * * *') {
                scheduledCheck = callback;
            }
        });

        startCronJobs(io);
        await Promise.resolve();

        expect(startScheduledDrafts).toHaveBeenCalledWith(io);
        expect(cron.schedule).toHaveBeenCalledWith('*/10 * * * * *', expect.any(Function));

        await scheduledCheck();
        expect(startScheduledDrafts).toHaveBeenCalledTimes(2);
    });
});
