#!/usr/bin/env node

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

const path = require('path');
const fs = require('fs');

const DisplayLocal = require('./lib/monitor/DisplayLocal');
const DisplayRemote = require('./lib/monitor/DisplayRemote');

const ConnectionManager = require('./lib/monitor/ConnectionManager');

const CaptureProcessor = require('./lib/monitor/CaptureProcessor');
const InterceptProcessor = require('./lib/monitor/InterceptProcessor');
const ListenProcessor = require('./lib/monitor/ListenProcessor');
const MonitorProcessor = require('./lib/monitor/MonitorProcessor');
const WebStatusProcessor = require('./lib/monitor/WebStatusProcessor');
const PublishProcessor = require('./lib/monitor/PublishProcessor');
const ReplayProcessor = require('./lib/monitor/ReplayProcessor');
const RequestPoller = require('./lib/monitor/RequestPoller');

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

const DEFAULT_CONFIG = {
    directory: '/opt/stiga-api/data',
    mac_device: 'D0:EF:76:64:32:BA',
    mac_base: 'FC:E8:C0:72:EC:62',
    capture_db: 'capture.db',
    listen_file: 'listen.log',
    intercept_port: 8083,
    webstatus_port: 3001,
    timing_levels_docked: 'status:30s,version:60m,settings:30m',
    timing_levels_undocked: 'status:15s,version:30m,settings:5m',
};

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

function parseTimingLevels(timingString) {
    return timingString
        .split(',')
        .map((part) => part.split(':'))
        .reduce((timing, [key, value]) => {
            if (value) {
                let milliseconds = 0;
                if (value.endsWith('s')) milliseconds = Number.parseInt(value) * 1000;
                else if (value.endsWith('m')) milliseconds = Number.parseInt(value) * 60 * 1000;
                else if (value.endsWith('h')) milliseconds = Number.parseInt(value) * 60 * 60 * 1000;
                if (milliseconds > 0 && ['version', 'settings', 'status'].includes(key)) timing[key] = milliseconds;
            }
            return timing;
        }, {});
}

// Parse a --replay window "<from-iso>..[<to-iso>]". ISO timestamps are full of hyphens, so the range
// separator is '..', not '-'. A missing end means "up to now".
function parseReplayWindow(spec) {
    const [fromRaw, toRaw] = String(spec).split('..');
    const from = Date.parse((fromRaw || '').trim());
    if (Number.isNaN(from)) throw new Error(`stiga-monitor: --replay: unparseable start time '${fromRaw}' (use ISO, e.g. 2026-07-15T09:00:00Z)`);
    const to = toRaw && toRaw.trim() ? Date.parse(toRaw.trim()) : Date.now();
    if (Number.isNaN(to)) throw new Error(`stiga-monitor: --replay: unparseable end time '${toRaw}' (use ISO, e.g. 2026-07-15T11:00:00Z)`);
    if (to <= from) throw new Error('stiga-monitor: --replay: end time must be after start time');
    return { from, to };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

class StigaMonitor {
    constructor(config) {
        this.config = { ...DEFAULT_CONFIG, ...config };
        this.processors = [];
        if (!fs.existsSync(this.config.directory)) fs.mkdirSync(this.config.directory, { recursive: true });
    }

    async start() {
        const { username, password, referencePosition, mapsApiKey, scheduleTimezone } = require('../api/StigaAPIConfig').load();
        // CLI --mqtt-broker beats stiga-config.js's brokerOverride. Setting this static here,
        // before any connection is constructed, ensures every subsequent MQTT connect uses it.
        if (this.config.mqttBroker) require('../api/StigaAPI').StigaAPIConnectionMQTT.brokerOverride = this.config.mqttBroker;
        const lat = this.config.location_lat ?? referencePosition?.latitude;
        const lon = this.config.location_lon ?? referencePosition?.longitude;
        if (lat === undefined || lon === undefined) throw new Error('stiga-monitor: RTK reference origin not set; provide --location_lat/--location_lon or referencePosition in stiga-config.js');

        const options = {
            robotMac: this.config.mac_device,
            baseMac: this.config.mac_base,
            location: { latitude: lat, longitude: lon },
        };

        this.displayLocal = new DisplayLocal({ ...options, background: this.config.background });
        options.logger = (message) => this.displayLocal.log(message);

        this.connectionManager = new ConnectionManager(username, password, { ...options });

        // one shared, reference-counted poller drives status/version/schedule requests for
        // every processor, so the requests go out once regardless of how many are running
        options.poller = new RequestPoller(this.connectionManager, {
            logger: options.logger,
            timingDocked: parseTimingLevels(this.config.timing_levels_docked),
            timingUndocked: parseTimingLevels(this.config.timing_levels_undocked),
        });

        if (this.config.monitor) {
            const monitor = new MonitorProcessor(this.connectionManager, this.displayLocal, { ...options });
            this.processors.push(monitor);
            this.displayLocal.updateStatus('monitor', 'ACTIVE');
        }

        if (this.config.capture) {
            const database = typeof this.config.capture === 'string' ? this.config.capture : this.config.capture_db;
            const capture = new CaptureProcessor(this.connectionManager, {
                ...options,
                database: path.join(this.config.directory, database),
            });
            this.processors.push(capture);
            this.displayLocal.updateStatus('capture', path.basename(database));
        }

        if (this.config.listen) {
            const file = typeof this.config.listen === 'string' ? this.config.listen : this.config.listen_file;
            const listen = new ListenProcessor(this.connectionManager, {
                ...options,
                logFile: path.join(this.config.directory, file),
            });
            this.processors.push(listen);
            this.displayLocal.updateStatus('listen', path.basename(file));
        }

        if (this.config.intercept) {
            const port = typeof this.config.intercept === 'number' ? this.config.intercept : this.config.intercept_port;
            const file = 'intercept.log';
            const intercept = new InterceptProcessor(this.connectionManager, {
                ...options,
                port,
                logFile: path.join(this.config.directory, file),
            });
            this.processors.push(intercept);
            this.displayLocal.updateStatus('intercept', `port:${port}`);
        }

        // --capture writes the very database --replay reads; running both at once would corrupt the replay.
        if (this.config.replay && this.config.capture) throw new Error('stiga-monitor: --capture cannot be combined with --replay (it would write the database being replayed)');

        let webstatusProcessor;
        if (this.config.webstatus) {
            const port = typeof this.config.webstatus === 'number' ? this.config.webstatus : this.config.webstatus_port;
            const apiKey = this.config.apikey ?? mapsApiKey;
            if (!apiKey) throw new Error('stiga-monitor: --webstatus requires a Google Maps API key; provide --apikey=KEY or set mapsApiKey in stiga-config.js');
            const { webstatus_auth: auth, webstatus_auth_scope: authScope, persist, persistDays, replay } = this.config;
            webstatusProcessor = new WebStatusProcessor(this.connectionManager, { ...options, port, apiKey, username, password, auth, authScope, persist, persistDays, scheduleTimezone, replay: Boolean(replay) });
            this.processors.push(webstatusProcessor);
            this.displayLocal.updateStatus('webstatus', `port:${port}${auth ? ' auth' : ''}${persist ? ' persist' : ''}${replay ? ' replay' : ''}`);
        }

        // MQTT publish bridge (to the house systems). Taps the webstatus summary, so it must come AFTER the
        // webstatus processor in the list — WebStatusProcessor registers its 'message' listener in start(),
        // and ours must fire after it so the state already reflects each message when we publish.
        if (this.config.publish) {
            if (!webstatusProcessor) throw new Error('stiga-monitor: --publish requires --webstatus (the bridge taps the webstatus summary stream)');
            const broker = typeof this.config.publish === 'string' ? this.config.publish : undefined;
            const publish = new PublishProcessor(this.connectionManager, { ...options, webstatus: webstatusProcessor, broker, topic: this.config.publishTopic, replay: Boolean(this.config.replay) });
            this.processors.push(publish);
            this.displayLocal.updateStatus('publish', `${broker || 'mqtt://localhost:1883'} ${this.config.publishTopic || 'stiga'}`);
        }

        // Replay must come LAST: it starts emitting captured messages, which only land where the webstatus and
        // publish processors are already listening.
        if (this.config.replay) {
            const { from, to } = parseReplayWindow(this.config.replay);
            const fast = Boolean(this.config.replayFast);
            const speed = this.config.replaySpeed || (fast ? 100 : 1);
            const maxGapMs = fast ? 500 : 10000;
            const database = path.join(this.config.directory, typeof this.config.capture === 'string' ? this.config.capture : this.config.capture_db);
            const replay = new ReplayProcessor(this.connectionManager, { ...options, database, from, to, speed, maxGapMs, loop: Boolean(this.config.replayLoop) });
            this.processors.push(replay);
            this.displayLocal.updateStatus('replay', `${speed}×${this.config.replayLoop ? ' loop' : ''}`);
        }

        // In replay there is no live broker: messages come from the capture database via ReplayProcessor.
        if (!this.config.replay) await this.connectionManager.connect();

        for (const processor of this.processors) await processor.start();
    }

    async stop() {
        for (const processor of this.processors) await processor.stop();
        if (this.connectionManager) await this.connectionManager.disconnect();
        if (this.displayLocal) this.displayLocal.destroy();
    }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

function displayHelp() {
    console.error(`
Stiga Monitor

Usage:
  stiga-monitor [options]

Operating Modes:
  --connect                    Connect to running instance (client mode)
  --background                 Run without display (server mode)
  --help                       Show this help and exit

Processor Options:
  --monitor                    Enable monitor mode
  --capture[=database]         Enable capture mode (default: capture.db)
  --listen[=filename]          Enable listen mode (default: listen.log)
  --intercept[=port]           Enable intercept mode (default: 8083)
  --webstatus[=port[/creds[/scope]]]  Enable real-time status web page (default port: 3001)
                               creds = user:pass (full basic-auth) or pass (any user)
                               scope = 'commands' (auth only the command box + endpoint; read-only stays open);
                                       omit to protect all access
  --persist[=dir]              Persist breadcrumb trail to disk across restarts
                               Default dir: /dev/shm. Implies --webstatus context
  --persist-days=N             Crumb retention in days (default 14, only with --persist)
  --mqtt-broker=id             Override MQTT broker suffix (e.g. broker, broker1, broker2)

MQTT Bridge (to the house systems — huuscon/huusmon):
  --publish[=mqtt://host:port] Mirror the live state to MQTT (default broker mqtt://localhost:1883).
                               Publishes stiga/state (retained), stiga/status, stiga/events; accepts
                               commands on stiga/request. Requires --webstatus (taps its summary).
  --publish-topic=name         Base MQTT topic (default: stiga)
  --replay=<from>..[<to>]      Drive everything from captured messages instead of a live broker, for
                               testing consumers. ISO times, '..' separator, end optional (=now):
                               --replay=2026-07-15T09:00:00Z..2026-07-15T11:00:00Z
  --replay-speed=N             Replay speed multiplier (1 = real time; default 1, or 100 with --replay-fast)
  --replay-fast                Shorthand for a fast replay (100× with gaps capped at 0.5s)
  --replay-loop                Loop the replay window forever

Configuration:
  --directory=dir              Data directory (default: '/opt/stiga-api/data')
  --mac_device=MAC             Device MAC address (default: D0:EF:76:64:32:BA)
  --mac_base=MAC               Base MAC address (default: FC:E8:C0:72:EC:62)
  --location_lat=LAT           RTK reference latitude (override stiga-config.js)
  --location_lon=LON           RTK reference longitude (override stiga-config.js)
  --apikey=KEY                 Google Maps API key for --webstatus (or mapsApiKey in stiga-config.js)

Monitor Timing Options:
  --timing-levels-docked       Timing when docked (default: status:30s,version:60m,settings:30m)
  --timing-levels-undocked     Timing when undocked (default: status:15s,version:30m,settings:5m)

Examples:
  stiga-monitor --monitor --capture=capture.db --listen=listen.log --intercept --background
  stiga-monitor --webstatus --apikey=YOUR_GOOGLE_MAPS_KEY
  stiga-monitor --webstatus=3001/admin:secret --apikey=YOUR_GOOGLE_MAPS_KEY
  stiga-monitor --webstatus=3001/secret --apikey=YOUR_GOOGLE_MAPS_KEY
  stiga-monitor --webstatus --apikey=KEY --persist --persist-days=30
  stiga-monitor --webstatus --apikey=KEY --persist=/var/lib/stiga
  stiga-monitor --monitor --timing-levels-undocked=status:10s,version:20m,settings:5m
  stiga-monitor --webstatus --apikey=KEY --publish                     (live → mqtt://localhost:1883 stiga/#)
  stiga-monitor --webstatus=3002 --apikey=KEY --publish --replay=2026-07-15T09:00:00Z..2026-07-15T11:00:00Z --replay-fast
  stiga-monitor --connect
`);
}

function parseArgs() {
    const config = {};
    process.argv
        .slice(2)
        .filter((arg) => arg.startsWith('--'))
        .map((arg) => arg.slice(2).split('='))
        .forEach(([key, value]) => {
            switch (key) {
                case 'capture':
                    config.capture = value || true;
                    break;
                case 'intercept':
                    config.intercept = value ? Number.parseInt(value) : true;
                    break;
                case 'webstatus':
                    if (value) {
                        // PORT[/creds[/scope]] — creds is user:pass or just pass; scope 'commands' limits auth
                        // to the command box + endpoint (read-only stays open), anything else = protect all.
                        // e.g. --webstatus=3001/pass, --webstatus=3001/user:pass, --webstatus=3001/pass/commands
                        const [portPart, credsPart, scopePart] = value.split('/');
                        config.webstatus = portPart ? Number.parseInt(portPart) : true;
                        if (credsPart) config.webstatus_auth = credsPart;
                        if (scopePart) config.webstatus_auth_scope = scopePart;
                    } else {
                        config.webstatus = true;
                    }
                    break;
                case 'apikey':
                    config.apikey = value;
                    break;
                case 'persist':
                    config.persist = value || true; // true = enable with default dir; string = override dir
                    break;
                case 'persist-days':
                    config.persistDays = Number.parseFloat(value);
                    break;
                case 'mqtt-broker':
                    config.mqttBroker = value;
                    break;
                case 'publish':
                    config.publish = value || true; // value = broker URL (mqtt://host:port); else mqtt://localhost:1883
                    break;
                case 'publish-topic':
                    config.publishTopic = value; // base MQTT topic (default: stiga)
                    break;
                case 'replay':
                    if (!value) {
                        console.error('--replay needs a window, e.g. --replay=2026-07-15T09:00:00Z..2026-07-15T11:00:00Z (end optional)');
                        process.exit(1);
                    }
                    config.replay = value;
                    break;
                case 'replay-speed':
                    config.replaySpeed = Number.parseFloat(value);
                    break;
                case 'replay-fast':
                    config.replayFast = true;
                    break;
                case 'replay-loop':
                    config.replayLoop = true;
                    break;
                case 'listen':
                    config.listen = value || true;
                    break;
                case 'monitor':
                    config.monitor = true;
                    break;
                //
                case 'directory':
                    config.directory = value;
                    break;
                case 'mac_device':
                    config.mac_device = value;
                    break;
                case 'mac_base':
                    config.mac_base = value;
                    break;
                case 'location_lat':
                    config.location_lat = Number.parseFloat(value);
                    break;
                case 'location_lon':
                    config.location_lon = Number.parseFloat(value);
                    break;
                case 'background':
                    config.background = true;
                    break;
                case 'connect':
                    config.connect = true;
                    break;
                case 'timing-levels-docked':
                    config.timing_levels_docked = value;
                    break;
                case 'timing-levels-undocked':
                    config.timing_levels_undocked = value;
                    break;
                case 'help':
                    displayHelp();
                    process.exit(0);
                    break;
                default:
                    console.error(`Unknown option: --${key}`);
                    process.exit(1);
            }
        });
    if (!config.connect && !config.capture && !config.intercept && !config.listen && !config.monitor && !config.webstatus && !config.publish && !config.replay) {
        displayHelp();
        process.exit(1);
    }
    return config;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

async function main() {
    const config = parseArgs();
    if (config.connect) {
        const client = new DisplayRemote();
        await client.connect();
        return;
    }
    const monitor = new StigaMonitor(config);
    ['SIGINT', 'SIGTERM'].forEach((signal) =>
        process.on(signal, async () => {
            await monitor.stop();
            process.exit(0);
        })
    );
    try {
        await monitor.start();
    } catch (e) {
        console.error('Fatal error:', e);
        await monitor.stop();
        process.exit(1);
    }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------

main();

// ------------------------------------------------------------------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------------------------------------------------------------------
