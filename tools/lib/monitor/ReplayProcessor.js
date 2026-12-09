// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ReplayProcessor: drives the other processors from historical capture.db messages instead of a live broker,
// for building and testing downstream consumers (huuscon/huusmon) without the mower being awake.
//
// It reads a [from, to] time window from the capture database and re-emits each stored (topic, data) row
// through the ConnectionManager's 'message' event — the exact seam the live broker feeds — so every attached
// processor (WebStatus builds state, Publish mirrors it to MQTT) reacts as if the mower were live. Messages
// are spaced by their real inter-arrival gaps, scaled by `speed` (1 = real time, 100 = 100×) and capped at
// `maxGapMs` so long idle/docked stretches don't stall the replay. Optionally loops the window forever.
//
// It opens its OWN read-only connection to the DB and pages by id (no cursor held across sleeps), so it
// coexists safely with the live stiga-monitor service writing the same capture.db.
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

const Database = require('better-sqlite3');

const PAGE_SIZE = 2000; // rows fetched per page (short query, no long-held read cursor)
const PROGRESS_EVERY = 5000; // log progress every N emitted messages

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------------------------------------------------------------------------------------------------

class ReplayProcessor {
    constructor(connection, options = {}) {
        this.connection = connection;
        this.logger = options.logger || console.log;
        this.database = options.database;
        this.from = options.from; // ms epoch (inclusive)
        this.to = options.to; // ms epoch (inclusive)
        this.speed = options.speed > 0 ? options.speed : 1;
        this.maxGapMs = options.maxGapMs ?? 10000;
        this.loop = options.loop === true;
        this.stopped = false;
        this.db = undefined;
    }

    async start() {
        this.db = new Database(this.database, { readonly: true, fileMustExist: true });
        this.db.pragma('query_only = true');
        const fromIso = new Date(this.from).toISOString();
        const toIso = new Date(this.to).toISOString();
        const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM messages WHERE timestamp >= ? AND timestamp <= ?').get(fromIso, toIso);
        this.logger(`Replay: ${count} messages from ${fromIso} to ${toIso} at ${this.speed}× (gap cap ${this.maxGapMs}ms)${this.loop ? ', looping' : ''}`);
        if (count === 0) {
            this.logger('Replay: nothing in that window — staying up with no activity (state will remain empty)');
            return;
        }
        this._page = this.db.prepare('SELECT id, timestamp, topic, data FROM messages WHERE id > ? AND timestamp >= ? AND timestamp <= ? ORDER BY id ASC LIMIT ?');
        // fire-and-forget: the run loop paces itself with awaited sleeps and reacts to this.stopped
        this._run(fromIso, toIso).catch((e) => this.logger(`Replay: error — ${e.message}`));
    }

    async stop() {
        this.stopped = true;
        if (this.db) {
            try {
                this.db.close();
            } catch {
                /* already closed */
            }
            this.db = undefined;
        }
    }

    async _run(fromIso, toIso) {
        do {
            let lastId = 0;
            let prevStamp;
            let emitted = 0;
            const started = Date.now();
            for (;;) {
                if (this.stopped) return;
                const rows = this._page.all(lastId, fromIso, toIso, PAGE_SIZE);
                if (rows.length === 0) break;
                for (const row of rows) {
                    if (this.stopped) return;
                    const stamp = Date.parse(row.timestamp);
                    if (prevStamp !== undefined) {
                        const wait = Math.min(Math.max(0, (stamp - prevStamp) / this.speed), this.maxGapMs);
                        if (wait > 0) await sleep(wait);
                        if (this.stopped) return;
                    }
                    prevStamp = stamp;
                    this.connection.emit('message', row.topic, row.data); // row.data is the stored BLOB (Buffer)
                    lastId = row.id;
                    if (++emitted % PROGRESS_EVERY === 0) this.logger(`Replay: ${emitted} messages (now at ${row.timestamp})`);
                }
            }
            this.logger(`Replay: window complete — ${emitted} messages in ${((Date.now() - started) / 1000).toFixed(1)}s wall`);
            if (this.loop && !this.stopped) this.logger('Replay: looping');
        } while (this.loop && !this.stopped);
        if (!this.loop) this.logger('Replay: done (process stays up; retained state holds, request channel still answers)');
    }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------

module.exports = ReplayProcessor;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
