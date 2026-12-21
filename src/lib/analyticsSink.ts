/**
 * Our own analytics store, fed from the app.
 *
 * PostHog, Firebase and Datadog already receive every event, but none of them
 * keeps history long enough for the backoffice rankings, the personal recap or
 * the Mi resumen funnel — those read the first-party store behind
 * `POST /analytics/events`. The website has fed it since day one; this is the
 * app's half, with the same payload.
 *
 * Unlike a browser tab, an app is backgrounded and killed without warning, and
 * is often offline. So events are kept on disk until the server has them:
 * written to AsyncStorage as they are queued, sent in batches on a timer, when
 * the queue fills and when the app goes to the background, and put back if the
 * request fails for a reason worth retrying. The server recomputes the last
 * three days of rollups every night, which is what makes a late batch count.
 *
 * Nothing here throws into the caller. Losing an event is acceptable; breaking
 * the tap that produced it is not.
 */
import { AppState, AppStateStatus, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as Crypto from 'expo-crypto';

const STORAGE_KEY = 'analytics_sink_queue_v1';

/** Matches MAX_EVENTS_PER_BATCH on the server. */
const MAX_BATCH = 50;
const FLUSH_AT = 20;
const FLUSH_INTERVAL_MS = 15_000;
/** A phone offline for days must not grow the queue without bound. */
const MAX_QUEUED = 1_000;
/**
 * Older than this and the nightly rollup no longer recomputes its day, so it
 * would sit in the raw table but never reach a ranking or a recap.
 */
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Back after this long in the background and it is a new session. */
const SESSION_IDLE_MS = 30 * 60 * 1000;

export interface SinkEvent {
    name: string;
    ts: string;
    program_id?: number;
    channel_id?: number;
    streamer_id?: number;
    program_name?: string;
    channel_name?: string;
    streamer_name?: string;
    properties?: Record<string, unknown>;
}

export interface SinkIdentity {
    user_gender?: string;
    user_age_group?: string;
    user_role?: string;
}

let queue: SinkEvent[] = [];
let identity: SinkIdentity = {};
let restored = false;
let started = false;
let flushing = false;
let timer: ReturnType<typeof setInterval> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let sessionId: string | null = null;

/**
 * Created on first use, never at import: this module loads with the app, and a
 * native call failing at that moment would take the launch down with it.
 */
function currentSession(): string {
    if (!sessionId) {
        try {
            sessionId = Crypto.randomUUID();
        } catch {
            sessionId = `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        }
    }
    return sessionId;
}
let backgroundedAt: number | null = null;

const toId = (value: unknown): number | undefined => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isInteger(parsed) ? parsed : undefined;
    }
    return undefined;
};

const toName = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;

/**
 * Promote ids and names out of the properties into the typed columns, as the
 * website does, so rankings aggregate on an indexed int. Names ride along as
 * the fallback the server resolves when there is no id.
 */
export function toSinkEvent(name: string, params?: Record<string, unknown>): SinkEvent {
    const {
        program_id,
        channel_id,
        streamer_id,
        program_name,
        channel_name,
        streamer_name,
        ...rest
    } = params ?? {};

    return {
        name,
        ts: new Date().toISOString(),
        program_id: toId(program_id),
        channel_id: toId(channel_id),
        streamer_id: toId(streamer_id),
        program_name: toName(program_name),
        channel_name: toName(channel_name),
        streamer_name: toName(streamer_name),
        properties: rest,
    };
}

/** Debounced: a burst of taps is one write, not ten. */
function persistSoon(): void {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
        persistTimer = null;
        void persistNow();
    }, 1_000);
}

async function persistNow(): Promise<void> {
    try {
        // Writing before the previous run's events are read back would
        // overwrite them with only what this run has queued so far.
        await restore();
        if (queue.length === 0) await AsyncStorage.removeItem(STORAGE_KEY);
        else await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
    } catch {
        // Storage full or unavailable: the events still live in memory.
    }
}

/** Events left on disk by a previous run go ahead of anything queued since. */
async function restore(): Promise<void> {
    if (restored) return;
    restored = true;
    try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (Array.isArray(saved)) queue = [...saved, ...queue].slice(-MAX_QUEUED);
    } catch {
        // A corrupt entry is dropped rather than retried forever.
        await AsyncStorage.removeItem(STORAGE_KEY).catch(() => undefined);
    }
}

function fresh(events: SinkEvent[]): SinkEvent[] {
    const cutoff = Date.now() - MAX_AGE_MS;
    return events.filter((e) => {
        const at = Date.parse(e.ts);
        return Number.isFinite(at) && at >= cutoff;
    });
}

/**
 * Worth sending again later: no response at all (offline, timeout) or the
 * server failing. A 4xx means this batch will never be accepted, so it goes.
 * 401 is retried by the api client itself after refreshing the token.
 */
function retriable(error: unknown): boolean {
    const status = (error as { response?: { status?: number } })?.response?.status;
    return status === undefined || status >= 500 || status === 429;
}

async function send(events: SinkEvent[]): Promise<void> {
    // Loaded here rather than at the top: api imports AuthContext, which
    // imports the analytics module this file belongs to.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { api } = require('../services/api');
    await api.post(
        '/analytics/events',
        {
            session_id: currentSession(),
            platform: Platform.OS === 'ios' ? 'ios' : 'android',
            app_version: Application.nativeApplicationVersion ?? undefined,
            ...identity,
            // device_id travels in the X-Device-Id header too, but the body is
            // what the ingest endpoint reads.
            device_id: await deviceId(),
            events,
        },
        { timeout: 15_000 },
    );
}

async function deviceId(): Promise<string | undefined> {
    try {
        // Same lazy load, same reason as api above.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DeviceService } = require('../services/device.service');
        return await DeviceService.getDeviceId();
    } catch {
        return undefined;
    }
}

export async function flushAnalyticsSink(): Promise<void> {
    if (flushing) return;
    flushing = true;
    try {
        await restore();
        // The common case every 15 seconds: nothing to send, so touch nothing.
        if (queue.length === 0) return;
        const pending = fresh(queue);
        queue = [];
        if (pending.length === 0) {
            await persistNow();
            return;
        }

        const failed: SinkEvent[] = [];
        for (let i = 0; i < pending.length; i += MAX_BATCH) {
            const batch = pending.slice(i, i + MAX_BATCH);
            try {
                await send(batch);
            } catch (error) {
                if (!retriable(error)) continue;
                // Offline or the server is down: keep this batch and the rest
                // for the next attempt instead of hammering it now.
                failed.push(...pending.slice(i));
                break;
            }
        }

        queue = [...failed, ...queue].slice(-MAX_QUEUED);
        await persistNow();
    } catch {
        // Ignore: the next tick tries again.
    } finally {
        flushing = false;
    }
}

function onAppState(state: AppStateStatus): void {
    if (state === 'background' || state === 'inactive') {
        backgroundedAt = Date.now();
        // The OS may kill the app any moment from here: disk first, then try.
        void persistNow().then(flushAnalyticsSink);
        return;
    }
    if (state === 'active') {
        if (backgroundedAt && Date.now() - backgroundedAt > SESSION_IDLE_MS) {
            sessionId = null;
        }
        backgroundedAt = null;
        void flushAnalyticsSink();
    }
}

function ensureStarted(): void {
    if (started) return;
    started = true;
    timer = setInterval(() => void flushAnalyticsSink(), FLUSH_INTERVAL_MS);
    AppState.addEventListener('change', onAppState);
    // Whatever the last run could not send goes out on the first tick.
    void restore();
}

/** Traits stored alongside each event; `user_role` is only used to drop admin events. */
export function setSinkIdentity(next: SinkIdentity): void {
    identity = {
        user_gender: next.user_gender,
        user_age_group: next.user_age_group,
        user_role: next.user_role,
    };
}

export function enqueueSinkEvent(event: SinkEvent): void {
    try {
        ensureStarted();
        queue.push(event);
        if (queue.length > MAX_QUEUED) queue = queue.slice(-MAX_QUEUED);
        persistSoon();
        if (queue.length >= FLUSH_AT) void flushAnalyticsSink();
    } catch {
        // Never let instrumentation break the caller.
    }
}

/** Test seam. */
export function __resetAnalyticsSink(): void {
    queue = [];
    identity = {};
    restored = false;
    started = false;
    flushing = false;
    if (timer) clearInterval(timer);
    timer = null;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    backgroundedAt = null;
    sessionId = null;
}
