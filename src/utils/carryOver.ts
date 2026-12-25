/** Shape needed to carry a cross-midnight block's tail into the next day. */
interface CarryOverSchedule {
    day_of_week: string;
    start_time: string;
    end_time: string;
    isWeeklyOverride?: boolean;
    schedule_type?: string | null;
}

const toMinutes = (time: string) => {
    const [h = 0, m = 0] = time.split(':').map(Number);
    return h * 60 + m;
};

/**
 * Tails of the previous day's cross-midnight blocks, placed at the start of `selectedDay`.
 *
 * The app (X-App-Version >= 1.0.9) gets cross-midnight airings as a single row (e.g.
 * thursday 16:45–01:00). The previous day's grid stretches that row into its overflow,
 * but the selected day only keeps rows whose day_of_week matches, so 00:00–01:00 would be
 * missing from its own day. Each such row is returned as a copy that starts at 00:00 on
 * `selectedDay`, keeping its id so live status still resolves. Rows that end exactly at
 * 00:00 have no tail.
 *
 * The week response covers one Monday–Sunday week, so for Monday the "previous day" is the
 * Sunday that comes after it. Only recurring weekly rows are carried in that case: an
 * override or a monthly airing on that Sunday says nothing about last Sunday.
 */
export function getCarryOverSchedules<T extends CarryOverSchedule>(
    schedules: T[],
    selectedDay: string,
    prevDay: string,
): T[] {
    const wrapsWeek = selectedDay === 'monday';

    return schedules
        .filter(s => {
            if (s.day_of_week !== prevDay) return false;
            const start = toMinutes(s.start_time);
            const end = toMinutes(s.end_time);
            if (end === 0 || end >= start) return false;
            if (wrapsWeek && (s.isWeeklyOverride || (s.schedule_type && s.schedule_type !== 'weekly'))) {
                return false;
            }
            return true;
        })
        .map(s => ({ ...s, day_of_week: selectedDay, start_time: '00:00' }));
}
