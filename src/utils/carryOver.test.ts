import { getCarryOverSchedules } from './carryOver';

const row = (day_of_week: string, start_time: string, end_time: string, extra: object = {}) => ({
    id: 1,
    day_of_week,
    start_time,
    end_time,
    ...extra,
});

describe('getCarryOverSchedules', () => {
    it('carries the tail of a cross-midnight block into the next day', () => {
        const result = getCarryOverSchedules([row('thursday', '16:45', '01:00')], 'friday', 'thursday');
        expect(result).toEqual([row('friday', '00:00', '01:00')]);
    });

    it('handles HH:MM:SS times', () => {
        const result = getCarryOverSchedules([row('monday', '23:00:00', '01:00:00')], 'tuesday', 'monday');
        expect(result).toEqual([row('tuesday', '00:00', '01:00:00')]);
    });

    it('ignores blocks that end exactly at midnight or do not cross it', () => {
        const schedules = [row('thursday', '22:00', '00:00'), row('thursday', '16:45', '23:59')];
        expect(getCarryOverSchedules(schedules, 'friday', 'thursday')).toEqual([]);
    });

    it('ignores rows from days other than the previous one', () => {
        expect(getCarryOverSchedules([row('wednesday', '23:00', '01:00')], 'friday', 'thursday')).toEqual([]);
    });

    it('on Monday only carries recurring weekly rows from Sunday', () => {
        const schedules = [
            row('sunday', '23:00', '01:00'),
            row('sunday', '23:00', '02:00', { isWeeklyOverride: true }),
            row('sunday', '23:00', '03:00', { schedule_type: 'monthly_dated' }),
            row('sunday', '23:00', '04:00', { schedule_type: 'weekly' }),
        ];
        const result = getCarryOverSchedules(schedules, 'monday', 'sunday');
        expect(result.map(s => s.end_time)).toEqual(['01:00', '04:00']);
    });
});
