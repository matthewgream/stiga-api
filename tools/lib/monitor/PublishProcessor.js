// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// PublishProcessor: bridges the robot's live state to MQTT for the house systems (huuscon/huusmon),
// following the <topic>/{state,status,events,request} convention of the other *tomqtt bridges on this
// host (see /opt/plejdtomqtt, /opt/yaletomqtt, …).
//
// It taps WebStatusProcessor._summary() — the same stiga-summary/1 contract the web page and /api/summary
// serve — and publishes a curated, position-free projection whenever it changes:
//
//   <topic>/state    retained JSON: { schema:'stiga-state/1', ts, online, age_seconds, robot:{…}, base:{…} }
//                    robot status/type/detail, docked, active, error, intervention, battery %, zone and
//                    zone/garden completion %, schedule enabled, firmware, hibernated. NO position/RTK —
//                    too chatty, not needed by the house display for now (can be added later).
//   <topic>/status   retained 'online' / 'offline' — this bridge's own liveness (LWT + beat)
//   <topic>/events   transient JSON: command round-trips ({ type:'request', ok, command, … })
//   <topic>/request  SUBSCRIBED: commands in, no auth (broker is the trust boundary, per the other bridges):
//                    {"command":"start"} {"command":"stop"} {"command":"home"} {"command":"reset-error"}
//                    {"command":"boot"} {"command":"force-cut","zone":2} {"command":"force-border-cut","zone":2}
//                    {"command":"schedule","enabled":true|false}
//
// State publishes are change-driven: every decoded MQTT message (live or replayed) nudges a short debounce,
// then we recompute the summary and publish only if the curated projection actually changed — so the stream
// of position updates (excluded from the projection) never causes a publish. A slow heartbeat refreshes the
// retained state and status beat regardless, so a consumer subscribing late (or after the robot goes stale)
// always converges.
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

const mqtt = require('mqtt');

const PUBLISH_DEBOUNCE_MS = 400; // coalesce a burst of messages into one state publish
const HEARTBEAT_MS = 60 * 1000; // refresh retained state + status beat regardless of change

// ------------------------------------------------------------------------------------------------------------------------------------------------------------

class PublishProcessor {
    constructor(connection, options = {}) {
        this.connection = connection;
        this.webstatus = options.webstatus; // the summary source (required)
        this.logger = options.logger || console.log;
        this.broker = options.broker || 'mqtt://localhost:1883';
        this.topic = (options.topic || 'stiga').replace(/\/+$/u, '');
        this.clientId = options.clientId || 'stigatomqtt';
        this.replay = options.replay === true;

        this.client = undefined;
        this.online = false; // connected to the broker
        this.lastStateKey = undefined; // change-detection key of the last published state
        this.debounceTimer = undefined;
        this.heartbeatTimer = undefined;
        this._onMessage = () => this._schedulePublish();
    }

    async start() {
        if (!this.webstatus) throw new Error('PublishProcessor: options.webstatus is required (the summary source)');
        this.client = mqtt.connect(this.broker, {
            clientId: `${this.clientId}-${Math.random().toString(16).slice(2, 8)}`,
            will: { topic: `${this.topic}/status`, payload: 'offline', retain: true },
            reconnectPeriod: 5000,
        });
        this.client.on('connect', () => {
            this.online = true;
            this.logger(`Publish: connected to ${this.broker}, topic ${this.topic}/#, requests on ${this.topic}/request${this.replay ? ' (replay)' : ''}`);
            this.client.subscribe(`${this.topic}/request`);
            this.client.publish(`${this.topic}/status`, 'online', { retain: true });
            this._publishState(true); // force a retained state on (re)connect
        });
        this.client.on('error', (e) => this.logger(`Publish: mqtt ${e.message}`));
        this.client.on('message', (topic, payload) => {
            if (topic === `${this.topic}/request`) this._handleRequest(payload.toString());
        });

        // Change-driven: webstatus processes each message first (it registers its listener in its own start(),
        // which runs before ours), so by the time our listener fires the state already reflects the message.
        this.connection.on('message', this._onMessage);

        this.heartbeatTimer = setInterval(() => {
            if (!this.online) return;
            this.client.publish(`${this.topic}/status`, 'online', { retain: true });
            this._publishState(true);
        }, HEARTBEAT_MS);

        this.logger(`Publish: started → ${this.broker} (${this.topic}/#)`);
    }

    async stop() {
        this.connection.removeListener('message', this._onMessage);
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        if (this.client)
            await new Promise((resolve) => this.client.publish(`${this.topic}/status`, 'offline', { retain: true }, () => this.client.end(false, resolve)));
        this.logger('Publish stopped');
    }

    //

    _schedulePublish() {
        if (this.debounceTimer) return;
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this._publishState(false);
        }, PUBLISH_DEBOUNCE_MS);
    }

    // Curated, position-free projection of the stiga-summary/1 contract. Positions, satellites and RTK
    // quality are deliberately dropped (chatty, and the house display doesn't need them yet). MAC falls
    // back to the connection's configured MAC so it is present even before the cloud supplies a name.
    _statePayload() {
        const s = this.webstatus._summary();
        const r = s.robot;
        const b = s.base;
        return {
            schema: 'stiga-state/1',
            ts: Math.floor(Date.now() / 1000),
            online: s.online,
            age_seconds: s.age_seconds,
            robot: {
                name: r.name,
                mac: r.mac || this.connection.getRobotMac(),
                hibernated: r.hibernated,
                status: r.status,
                status_detail: r.status_detail,
                status_note: r.status_note,
                docked: r.docked,
                active: r.active,
                error: r.error,
                intervention_required: r.intervention_required,
                battery_percent: r.battery_percent,
                zone: r.zone,
                zone_completed_percent: r.zone_completed_percent,
                garden_completed_percent: r.garden_completed_percent,
                schedule_enabled: r.schedule_enabled,
                firmware: r.firmware,
                updated_status: r.updated_status,
            },
            base: this._basePayload(b.online),
        };
    }

    // Full base-station health. The base is static and low-rate (STATUS ~every 25s), so — unlike the robot,
    // whose position stream is far too verbose — we forward EVERYTHING the webui base-hover shows: status,
    // position, GNSS/RTK, network, firmware. Sourced from the live state model (richer than the flat summary);
    // `online` comes from the summary (base freshness, not gated by the robot's hibernation).
    _basePayload(online) {
        /* eslint-disable unicorn/no-null -- explicit null keeps a stable shape for consumers (huuscon/HA). */
        const b = this.webstatus.state.base || {};
        const st = b.status || {};
        const loc = b.location;
        const net = b.network;
        const ver = b.version;
        return {
            mac: b.mac || this.connection.getBaseMac(),
            online,
            status: st.type ?? null,
            status_value: st.value ?? null,
            status_detail: st.detail ?? null,
            status_flag: st.flag ?? null,
            led: st.led ?? null,
            latitude: b.latitude ?? null,
            longitude: b.longitude ?? null,
            gnss: loc ? { satellites: loc.satellites, coverage: loc.coverage, rtk_quality: loc.rtkQuality, offset_distance_m: loc.offsetDistance } : null,
            network: net ? { name: net.name, type: net.type, band: net.band, rssi: net.rssi, rsrp: net.rsrp, rsrq: net.rsrq, quality: net.sq } : null,
            version: ver ? { hardware: ver.hardware, firmware: ver.firmware, build: ver.build, modem: ver.modem } : null,
            firmware: ver?.firmware ?? null,
            updated_status: b.updatedStatus ?? null,
        };
        /* eslint-enable unicorn/no-null */
    }

    _publishState(force) {
        if (!this.online) return;
        const payload = this._statePayload();
        // Change key ignores the purely time-varying fields (ts, age_seconds) so a position-only update —
        // which touches none of the curated fields — does not trigger a publish.
        const key = JSON.stringify({ ...payload, ts: 0, age_seconds: 0 });
        if (!force && key === this.lastStateKey) return;
        this.lastStateKey = key;
        this.client.publish(`${this.topic}/state`, JSON.stringify(payload), { retain: true });
    }

    _event(object) {
        if (this.online) this.client.publish(`${this.topic}/events`, JSON.stringify({ ...object, ts: Math.floor(Date.now() / 1000) }));
    }

    // Incoming command on <topic>/request. Validates and dispatches via the shared command path, then echoes
    // the outcome on <topic>/events. In replay (or whenever the live MQTT link is down) the dispatch is refused
    // with ok:false / 'MQTT not connected' — the full request→event shape still round-trips for consumers to
    // build against, the command just isn't sent.
    _handleRequest(text) {
        let request;
        try {
            request = JSON.parse(text);
        } catch {
            this.logger(`Publish: request not JSON: ${text.slice(0, 120)}`);
            this._event({ type: 'request', ok: false, error: 'not JSON', request: text.slice(0, 200) });
            return;
        }
        if (!request || typeof request !== 'object') {
            this._event({ type: 'request', ok: false, error: 'not a JSON object' });
            return;
        }
        const command = String(request.command ?? request.action ?? '').toLowerCase();
        if (!command) {
            this._event({ type: 'request', ok: false, error: 'needs "command"' });
            return;
        }
        // schedule is expressed as {"command":"schedule","enabled":bool}; map to the underlying name.
        let name = command;
        if (command === 'schedule') name = request.enabled === false ? 'schedule-off' : 'schedule-on';
        const result = this.webstatus.executeRobotCommand(name, { zone: request.zone });
        const echo = { command, ...(request.zone === undefined ? {} : { zone: request.zone }), ...(command === 'schedule' ? { enabled: request.enabled !== false } : {}) };
        this.logger(`Publish: request ${command}${request.zone === undefined ? '' : ' zone ' + request.zone} → ${result.ok ? 'ok' : 'refused: ' + result.error}`);
        this._event({ type: 'request', ok: result.ok, ...(result.command ? { dispatched: result.command } : {}), ...(result.error ? { error: result.error } : {}), request: echo });
    }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------

module.exports = PublishProcessor;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
