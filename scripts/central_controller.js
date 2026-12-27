/**
 * ========================================================================
 * CENTRAL BATHROOM CONTROLLER V3 - COMPLETE SERVICE ARCHITECTURE
 * Location: Ceiling Central Junction Box (192.168.1.100)
 * Hardware: Shelly 2PM Gen 4 (S4SW-002P16EU)
 * 
 * Connected Nodes:
 * - Ceiling Downlights: Relay 0 (Local)
 * - Extractor Fan:      Relay 1 (Local)
 * - Plinth Mood Strip:  Shelly Plus RGBW PM (192.168.1.101)
 * - Heated Towel Rail:  Shelly 1 PM Mini Gen 4 (192.168.1.102)
 * - Vanity Mirror:      Shelly 1 Gen 4 (192.168.1.103)
 * - Environment Sensor: Shelly BLU H&T Display (Countertop)
 * 
 * Core Capabilities:
 * 1. Circadian Nighttime Mode (Plinth automatically dims to 30% between 22:30-06:30)
 * 2. Visual Alert Engine with Custom Brightness Overrides & Repeat Multipliers
 * 3. Zero Custom Virtual Components (Clean Shelly app tile; logs to console/HA)
 * 4. Milestone-Only KVS State Tracking (Flash-safe, queryable via KVS.GetMany)
 * 5. mmWave Occupancy Tracking (Sees through glass, no 20m timer needed)
 * 6. 10-Second Pre-Vacancy Warning Flash (Gentle pulse before lights turn off)
 * 7. 15-Second Anti-Timeout State Restoration (Caches & restores exact lighting/dim level)
 * 8. 5-Minute Continuous Occupancy Odor Clearance (Automatic fan start)
 * 9. Anti-Creep Humidity Baseline Lock (Freezes EMA baseline during showers)
 * 10. Heated Towel Rail Thermostat with Night Quiet Hours (<16°C ON, >=18°C OFF)
 * 11. Pull Cord Gesture Decoder (Single: Lights / Double: Fan + 30m Quiet Block)
 * ========================================================================
 */

// ========================================================================
// 1. CONFIGURATION & CONSTANTS
// ========================================================================

const STATES = {
  PRESENCE: { VACANT: "VACANT", PRESENT: "PRESENT", WARNING: "WARNING" },
  FAN:      { OFF: "OFF", ON_HUM: "ON_HUM", ON_MANUAL: "ON_MANUAL", OFF_PENDING: "OFF_PENDING", OFF_BLOCKED: "OFF_BLOCKED" },
  LIGHT:    { ON: "ON", OFF: "OFF" }
};

const CONFIG = {
  // Physical I/O Channels
  swLight:               0,                  // Switch 0: Ceiling Downlights (4x Spotlights)
  swFan:                 1,                  // Switch 1: Extractor Fan
  inputPull:             "input:0",          // Input 0: Pull Cord (Detached)
  inputPIR:              "input:1",          // Input 1: mmWave Occupancy Sensor (Detached)

  // BTHome Environmental Sensors (Countertop BLU H&T Display)
  humSensor:             "bthomesensor:202", // Relative Humidity (%)
  tempSensor:            "bthomesensor:203", // Temperature (°C)
  lightSensor:           "bthomesensor:201", // Ambient Background Light (Binary: true = illuminated, false = dark)
  batSensor:             "bthomesensor:200", // Battery Level (%)
  btDevice:              "bthomedevice:200", // Master BLE Device

  // Network Peer Devices (Local Subnet RPC)
  plinthIP:              "192.168.1.101",     // Shelly Plus RGBW PM
  towelRailIP:           "192.168.1.102",     // Shelly 1 PM Mini Gen 4
  mirrorIP:              "192.168.1.103",     // Shelly 1 Gen 4 (Vanity Mirror)

  // Circadian & Ambient Nighttime Mode & Plinth Brightness
  nightModeSource:       "SENSOR",           // "SENSOR" (Sensor priority with solar/schedule backup), "SCHEDULE", "SOLAR", or "HYBRID"
  useSolarSchedule:      true,               // Automatically track sunset/sunrise for schedule backup
  sensorStaleTimeout:    1800,               // 30 minutes: If no BLE packet within 1800s, sensor is stale -> solar backup
  nightStart:            "22:30",            // Fixed clock fallback start (used if useSolarSchedule is false)
  nightEnd:              "06:30",            // Fixed clock fallback end (used if useSolarSchedule is false)
  plinthDayBrightness:   100,                // 100% white channel in daytime
  plinthNightBrightness: 30,                 // 30% white channel at night (gentle pathfinder)
  plinthNormalTransition: 1.0,               // 1.0s gentle fade during normal day/night operation

  // Environmental Extraction Tuning
  emaAlpha:              0.025,              // Baseline EMA smoothing weight
  trigOffsetHum:         10.0,               // % RH above baseline to trigger fan
  stopOffsetHum:         5.0,                // % RH above baseline to stop fan
  fanMinRun:             600,                // 10 minutes minimum runtime (seconds)
  fanMaxRun:             7200,               // 2 hours safety cutoff (seconds)
  fanBlockTime:          1800,               // 30 minutes manual quiet-mode block (seconds)
  fanManualOverrun:      600,                // 10 minutes overrun after vacancy for manual or odor clearance runs (seconds)

  // Occupancy & Lighting Tuning
  odorDelayTime:         300,                // 5 minutes continuous occupancy before fan starts
  warningTime:           10,                 // 10 seconds pre-vacancy warning flash
  restoreWindow:         15,                 // 15 seconds anti-timeout state restoration window
  doublePullGap:         1200,               // Max ms between pulls for double-pull gesture
  vacantLightTimeout:    120,                // 2 minutes safety auto-off if lights turned on while vacant

  // Heated Towel Rail Thermostat & Quiet Hours
  thermoSetpoint:        16.0,               // Towel rail ON when counter temp < 16.0°C
  thermoHyst:            2.0,                // Towel rail OFF when counter temp >= 18.0°C
  thermoQuietStart:      "22:30",            // 10:30 PM: Heating quiet hours start
  thermoQuietEnd:        "06:30",            // 06:30 AM: Heating quiet hours end
  thermoKeepAliveInterval: 1200              // 20 minutes: Refresh pulse to reset Mini's 1-hour hardware safety timer
};

// ========================================================================
// 2. DECLARATIVE VISUAL ALERT PATTERNS (With Brightness & Repeat)
// ========================================================================

const PATTERNS = {
  // 🚪 Ring Doorbell: Alternates Downlights vs Plinth (at 100% brightness) 3 times (1.0s interval, instant snap)
  doorbell: {
    intervalSec: 1.0,
    repeat: 3,
    plinthTransition: 0.0, // 0.0s instant snap for doorbell
    steps: [
      { light: false, plinth: { on: true, brightness: 100 } },
      { light: true,  plinth: { on: false } }
    ]
  },

  // 🌙 Gentle Notice: Soft pulses of the plinth strip at 30% (leaves downlights untouched)
  gentle: {
    intervalSec: 0.8,
    repeat: 2,
    plinthTransition: 0.5, // 0.5s gentle breathing pulse for gentle notice
    steps: [
      { plinth: { on: false } },
      { plinth: { on: true, brightness: 30 } }
    ]
  },

  // 🚨 Urgent Alarm: Rapid synchronised strobe 6 times at full 100% brightness
  urgent: {
    intervalSec: 0.25,
    repeat: 6,
    plinthTransition: 0.0, // 0.0s instant snap for urgent alarm
    steps: [
      { light: true,  plinth: { on: true, brightness: 100 } },
      { light: false, plinth: { on: false } }
    ]
  }
};

// ========================================================================
// 3. CENTRAL TIMER MANAGER (Leak-Free & Safe)
// ========================================================================

const TimerManager = {
  _jobs: {},
  _handle: null,
  _lastWall: 0,
  _lastUptime: 0,
  _monoMs: 0,
  _runningDue: false,

  _nowMs: function () {
    let wall = Date.now();
    let sys = Shelly.getComponentStatus("sys");
    let up = (sys && typeof sys.uptime === "number") ? sys.uptime : this._lastUptime;
    if (this._lastWall === 0) {
      this._lastWall = wall;
      this._lastUptime = up;
      this._monoMs = wall;
      return this._monoMs;
    }
    let d = wall - this._lastWall;
    if (d < 0 || d > 25000) {
      let du = (up - this._lastUptime) * 1000;
      d = (du > 0) ? du : 0;
    }
    this._monoMs += d;
    this._lastWall = wall;
    this._lastUptime = up;
    return this._monoMs;
  },

  _scheduleNext: function () {
    if (this._runningDue) return;
    if (this._handle !== null) {
      try { Timer.clear(this._handle); } catch (e) {}
      this._handle = null;
    }
    let now = this._nowMs();
    let earliest = 0;
    for (let name in this._jobs) {
      let job = this._jobs[name];
      if (!job) continue;
      if (earliest === 0 || job.nextAt < earliest) {
        earliest = job.nextAt;
      }
    }
    if (earliest === 0) return;
    let delay = earliest - now;
    if (delay < 50) delay = 50;
    if (delay > 15000) delay = 15000;
    this._handle = Timer.set(delay, false, function () {
      TimerManager._handle = null;
      TimerManager._runDue();
    });
  },

  _runDue: function () {
    this._runningDue = true;
    let now = this._nowMs();
    let due = [];
    for (let name in this._jobs) {
      let job = this._jobs[name];
      if (job && now >= job.nextAt) {
        due.push(name);
      }
    }
    for (let i = 0; i < due.length; i++) {
      let name = due[i];
      let job = this._jobs[name];
      if (!job || now < job.nextAt) continue;
      let cb = job.cb;
      if (job.repeatMs > 0) {
        job.nextAt = now + job.repeatMs;
      } else {
        this._jobs[name] = null;
      }
      try {
        cb();
      } catch (e) {
        logEvent("TimerManager", "Err in " + name + ": " + e);
      }
    }
    this._runningDue = false;
    this._scheduleNext();
  },

  start: function (name, durationSec, callback) {
    let ms = Math.round(durationSec * 1000);
    if (ms < 0) ms = 0;
    this._jobs[name] = { nextAt: this._nowMs() + ms, repeatMs: 0, cb: callback };
    this._scheduleNext();
  },

  interval: function (name, durationSec, callback) {
    let ms = Math.round(durationSec * 1000);
    if (ms < 100) ms = 100;
    this._jobs[name] = { nextAt: this._nowMs() + ms, repeatMs: ms, cb: callback };
    this._scheduleNext();
  },

  cancel: function (name) {
    if (this._jobs[name]) {
      this._jobs[name] = null;
      this._scheduleNext();
    }
  },

  isActive: function (name) {
    return !!this._jobs[name];
  },

  nowMs: function () {
    return this._nowMs();
  },

  nowSec: function () {
    return Math.floor(this._nowMs() / 1000);
  }
};

// ========================================================================
// 4. SAFE RPC CALL QUEUE & KVS WRITER (Prevents Queue Overflow & Flash Wear)
// ========================================================================

function logEvent(tag, message) {
  console.log("[" + tag + "] " + message);
}

const LocalRpc = {
  _queue: [],
  _inFlight: 0,
  _maxInFlight: 2,

  call: function (method, params, callback) {
    if (this._queue.length >= 8) {
      logEvent("LocalRpc", "Warning: Queue full (8), dropping call to " + method);
      return;
    }
    this._queue.push({ method: method, params: params, callback: callback });
    this._drain();
  },

  _drain: function () {
    if (this._inFlight >= this._maxInFlight || this._queue.length === 0) return;

    let item = this._queue[0];
    this._queue = this._queue.slice(1);
    this._inFlight++;

    let self = this;
    try {
      Shelly.call(item.method, item.params, function (res, errCode, errMsg) {
        self._inFlight--;
        if (self._inFlight < 0) self._inFlight = 0;

        if (typeof item.callback === "function") {
          try {
            item.callback(res, errCode, errMsg);
          } catch (e) {
            logEvent("LocalRpc", "Callback error in " + item.method + ": " + e);
          }
        }
        self._drain();
      });
    } catch (e) {
      self._inFlight--;
      if (self._inFlight < 0) self._inFlight = 0;
      logEvent("LocalRpc", "Shelly.call exception on " + item.method + ": " + e);

      if (!TimerManager.isActive("local_rpc_retry")) {
        TimerManager.start("local_rpc_retry", 0.25, function () {
          LocalRpc._drain();
        });
      }
    }
  }
};

const HttpQueue = {
  _queue: [],
  _inFlight: 0,
  _maxInFlight: 1,
  _fails: {},
  _backoffUntil: {},

  post: function (ip, bodyStr, callback, coalesceKey) {
    let now = TimerManager.nowMs();
    if (this._backoffUntil[ip] && now < this._backoffUntil[ip]) {
      if (typeof callback === "function") {
        try { callback(null, -1, "peer_backoff"); } catch (e) {}
      }
      return;
    }

    // Coalesce queued requests matching both IP and coalesceKey
    if (coalesceKey) {
      for (let i = 0; i < this._queue.length; i++) {
        if (this._queue[i].ip === ip && this._queue[i].key === coalesceKey) {
          this._queue[i].body = bodyStr;
          this._queue[i].callback = callback;
          return;
        }
      }
    }

    if (this._queue.length >= 8) {
      logEvent("HttpQueue", "Warning: Queue full (8), dropping request to " + ip);
      if (typeof callback === "function") {
        try { callback(null, -2, "queue_full"); } catch (e) {}
      }
      return;
    }

    this._queue.push({ ip: ip, body: bodyStr, callback: callback, key: coalesceKey || "" });
    this._drain();
  },

  _drain: function () {
    if (this._inFlight >= this._maxInFlight || this._queue.length === 0) return;

    let item = this._queue[0];
    this._queue = this._queue.slice(1);
    this._inFlight++;

    let self = this;
    let targetIp = item.ip;
    try {
      Shelly.call("HTTP.POST", {
        url: "http://" + targetIp + "/rpc",
        body: item.body,
        timeout: 3
      }, function (res, errCode, errMsg) {
        self._inFlight--;
        if (self._inFlight < 0) self._inFlight = 0;

        let failed = (errCode !== 0 || !res || (res.code && res.code >= 400));
        if (failed) {
          let cnt = (self._fails[targetIp] || 0) + 1;
          self._fails[targetIp] = cnt;
          if (cnt >= 2) {
            let cooldownMs = (targetIp === CONFIG.towelRailIP) ? 180000 : 30000;
            self._backoffUntil[targetIp] = TimerManager.nowMs() + cooldownMs;
            logEvent("HttpQueue", "Peer " + targetIp + " unreachable (" + cnt + " fails), backing off " + (cooldownMs / 1000) + "s");
          }
        } else {
          self._fails[targetIp] = 0;
          self._backoffUntil[targetIp] = 0;
        }

        if (typeof item.callback === "function") {
          try {
            item.callback(res, errCode, errMsg);
          } catch (e) {
            logEvent("HttpQueue", "Callback error for " + targetIp + ": " + e);
          }
        }
        self._drain();
      });
    } catch (e) {
      self._inFlight--;
      if (self._inFlight < 0) self._inFlight = 0;
      logEvent("HttpQueue", "HTTP.POST exception to " + targetIp + ": " + e);

      if (!TimerManager.isActive("http_rpc_retry")) {
        TimerManager.start("http_rpc_retry", 0.5, function () {
          HttpQueue._drain();
        });
      }
    }
  }
};

const KvsCache = {};

function writeKVS(key, value) {
  if (KvsCache[key] === value) return; // Deduplicate to avoid redundant RPC slots and flash wear
  KvsCache[key] = value;
  LocalRpc.call("KVS.Set", { key: key, value: value });
}

function isTimeBetween(startStr, endStr) {
  let d = new Date();
  let curMin = d.getHours() * 60 + d.getMinutes();

  let sParts = startStr.split(":");
  let startMin = Number(sParts[0]) * 60 + Number(sParts[1]);

  let eParts = endStr.split(":");
  let endMin = Number(eParts[0]) * 60 + Number(eParts[1]);

  if (startMin > endMin) {
    // Overnight window (e.g. 22:30 to 06:30)
    return (curMin >= startMin || curMin < endMin);
  } else {
    return (curMin >= startMin && curMin < endMin);
  }
}

// ========================================================================
// 5. STATE RESTORATION SERVICE (Snapshot Engine)
// ========================================================================

const StateRestorer = {
  snapshot: null,
  restoreUntilTs: 0,

  save: function () {
    this.snapshot = {
      ts: TimerManager.nowSec(),
      spotlightOn: (SpotlightService.state === STATES.LIGHT.ON),
      ambienceOn: (AmbienceService.state === STATES.LIGHT.ON),
      ambienceBrightness: AmbienceService.currentBrightness,
      fanState: FanService.state
    };
  },

  restore: function () {
    if (!this.snapshot) return false;

    let now = TimerManager.nowSec();
    let diff = now - this.snapshot.ts;

    if (diff <= CONFIG.restoreWindow) {
      this.restoreUntilTs = TimerManager.nowMs() + 1000;
      logEvent("StateRestorer", "Restoring prior lighting state (" + diff.toFixed(1) + "s ago)");

      SpotlightService.set(this.snapshot.spotlightOn);
      AmbienceService.set(this.snapshot.ambienceOn, this.snapshot.ambienceBrightness);
      MirrorService.set(true);

      this.snapshot = null;
      return true;
    }

    this.snapshot = null;
    return false;
  }
};

// ========================================================================
// 6. SPOTLIGHT SERVICE (Ceiling Downlights Relay 0)
// ========================================================================

const SpotlightService = {
  state: STATES.LIGHT.OFF,

  armVacantGuard: function () {
    if (this.state === STATES.LIGHT.ON && PresenceService.state === STATES.PRESENCE.VACANT) {
      TimerManager.start("vacant_light_guard", CONFIG.vacantLightTimeout, function () {
        if (PresenceService.state === STATES.PRESENCE.VACANT && SpotlightService.state === STATES.LIGHT.ON) {
          logEvent("Spotlight", "Vacant light timeout -> Entering Warning");
          PresenceService.enterWarning();
        }
      });
    } else {
      TimerManager.cancel("vacant_light_guard");
    }
  },

  set: function (turnOn) {
    this.state = turnOn ? STATES.LIGHT.ON : STATES.LIGHT.OFF;
    LocalRpc.call("Switch.Set", { id: CONFIG.swLight, on: turnOn });
    logEvent("Spotlight", "Set to " + this.state);
    this.armVacantGuard();
  },

  toggle: function () {
    this.set(this.state === STATES.LIGHT.OFF);
  },

  handleEvent: function (isOn) {
    if (PresenceService.state === STATES.PRESENCE.WARNING || (TimerManager.nowMs() < StateRestorer.restoreUntilTs) || AlertService.isPlaying) return;
    this.state = isOn ? STATES.LIGHT.ON : STATES.LIGHT.OFF;
    this.armVacantGuard();
  }
};

// ========================================================================
// 7. AMBIENCE & MIRROR SERVICES (Plinth RGBW & Vanity Mirror)
// ========================================================================

const AmbienceService = {
  state: STATES.LIGHT.OFF,
  currentBrightness: 100,
  lastBackgroundDark: true, // Sampled from light sensor while room is unlit

  updateBackgroundLight: function (isLightDetected) {
    // Only update background ambient reading when all bathroom lights are OFF
    // This prevents the bathroom's own spotlights or plinth from corrupting the baseline!
    if (this.state === STATES.LIGHT.OFF && SpotlightService.state === STATES.LIGHT.OFF) {
      this.lastBackgroundDark = !isLightDetected;
      logEvent("Ambience", "Background Ambient Light Update: " + (isLightDetected ? "Illuminated (Day)" : "Dark (Night)"));
    }
  },

  solarNight: true, // Synced via astronomical @sunset/@sunrise schedule jobs and KVS

  setSolarNight: function (isNight) {
    this.solarNight = !!isNight;
    logEvent("Ambience", "Astronomical Solar Schedule: " + (isNight ? "Sunset -> Solar Night" : "Sunrise -> Solar Day"));
  },

  isScheduleNight: function () {
    if (CONFIG.useSolarSchedule) {
      return this.solarNight;
    }
    return isTimeBetween(CONFIG.nightStart, CONFIG.nightEnd);
  },

  isNightMode: function () {
    let sLight = Shelly.getComponentStatus(CONFIG.lightSensor);
    let nowSec = Math.floor(Date.now() / 1000);
    let isStale = (!sLight || typeof sLight.last_updated_ts !== "number" || (nowSec - sLight.last_updated_ts) > CONFIG.sensorStaleTimeout);

    if (CONFIG.nightModeSource === "SENSOR") {
      if (!isStale) {
        // Sensor has priority and reading is fresh!
        return this.lastBackgroundDark;
      } else {
        // Sensor is stale (BLE disconnect or dead battery) -> Fallback to solar/clock schedule
        let isNight = this.isScheduleNight();
        logEvent("Ambience", "Light sensor stale (> " + CONFIG.sensorStaleTimeout + "s). Using " + (CONFIG.useSolarSchedule ? "astronomical solar" : "clock") + " schedule backup (" + (isNight ? "Night" : "Day") + ").");
        return isNight;
      }
    }

    if (CONFIG.nightModeSource === "SOLAR") {
      return this.solarNight;
    }

    if (CONFIG.nightModeSource === "SCHEDULE") {
      return isTimeBetween(CONFIG.nightStart, CONFIG.nightEnd);
    }

    // HYBRID: Active when solar/clock night window is active AND verified by dark ambient background
    if (!isStale) {
      return this.isScheduleNight() && this.lastBackgroundDark;
    } else {
      return this.isScheduleNight();
    }
  },

  set: function (turnOn, overrideBrightness, transitionSec) {
    this.state = turnOn ? STATES.LIGHT.ON : STATES.LIGHT.OFF;

    if (!turnOn) {
      let offParams = { id: 0, on: false };
      if (typeof transitionSec === "number") offParams.transition_duration = transitionSec;
      let payload = JSON.stringify({ id: 1, method: "RGBW.Set", params: offParams });
      HttpQueue.post(CONFIG.plinthIP, payload, null, "rgbw_set");
      return;
    }

    // Determine Brightness:
    // 1. Explicit override passed in (e.g. from a Pattern or StateRestorer)
    // 2. Or automatic Nighttime (30%) vs Daytime (100%)
    let bPct = CONFIG.plinthDayBrightness;
    let nightActive = this.isNightMode();
    if (typeof overrideBrightness === "number") {
      bPct = overrideBrightness;
    } else if (nightActive) {
      bPct = CONFIG.plinthNightBrightness;
    }
    this.currentBrightness = bPct;

    let whiteVal = Math.round(bPct * 2.55); // 0-100% -> 0-255
    let onParams = { id: 0, on: true, brightness: bPct, white: whiteVal };
    if (typeof transitionSec === "number") onParams.transition_duration = transitionSec;
    let payload = JSON.stringify({
      id: 1,
      method: "RGBW.Set",
      params: onParams
    });
    HttpQueue.post(CONFIG.plinthIP, payload, null, "rgbw_set");
    logEvent("Ambience", "Set ON at " + bPct + "% brightness (white: " + whiteVal + ") [NightMode: " + nightActive + "]");
  }
};

const MirrorService = {
  set: function (turnOn) {
    let payload = JSON.stringify({ id: 1, method: "Boolean.Set", params: { id: 200, value: turnOn } });
    HttpQueue.post(CONFIG.mirrorIP, payload, null, "mirror_set");
  }
};

// ========================================================================
// 8. PRESENCE SERVICE (mmWave Native Tracking & 5m Odor Timer)
// ========================================================================

const PresenceService = {
  state: STATES.PRESENCE.VACANT,

  update: function (isOccupied) {
    if (isOccupied) {
      logEvent("Presence", "Occupancy Active");

      TimerManager.cancel("presence_warning");
      TimerManager.cancel("pulse_toggle");
      TimerManager.cancel("vacant_light_guard");

      // If fan was in manual overrun pending turn-off (or ON_MANUAL with overrun armed), re-engage active manual run
      if ((FanService.state === STATES.FAN.OFF_PENDING && !FanService.targetHum) || (FanService.state === STATES.FAN.ON_MANUAL && FanService.pendingOffTs > 0)) {
        logEvent("Fan", "Occupant returned during manual overrun -> Re-engaging ON_MANUAL");
        TimerManager.cancel("fan_off");
        FanService.pendingOffTs = 0;
        FanService.state = STATES.FAN.ON_MANUAL;
      }

      // 5-Minute Continuous Occupancy Odor Timer
      if (!TimerManager.isActive("odor_clearance") && FanService.state === STATES.FAN.OFF) {
        TimerManager.start("odor_clearance", CONFIG.odorDelayTime, function () {
          logEvent("Presence", "5-Minute Continuous Occupancy Reached -> Engaging Odor Extraction");
          FanService.requestOn("OdorClearance");
        });
      }

      // Try to restore previous lighting snapshot if re-triggered within 15s
      let wasRestored = StateRestorer.restore();
      if (!wasRestored && this.state !== STATES.PRESENCE.PRESENT) {
        // First entry into vacant room (or cancelled warning without snapshot):
        // Plinth turns on at Nighttime (30%) or Daytime (100%) brightness automatically!
        AmbienceService.set(true);
        MirrorService.set(true);
      }
      this.state = STATES.PRESENCE.PRESENT;

    } else {
      logEvent("Presence", "Occupancy Inactive (1m Hardware DIP Expired)");

      // Cancel 5m odor timer if occupant leaves before 5 minutes
      TimerManager.cancel("odor_clearance");

      if (this.state === STATES.PRESENCE.PRESENT) {
        // Enter gentle 10-second pre-vacancy warning flash
        this.enterWarning();
      }
    }
  },

  enterWarning: function () {
    if (AlertService.isPlaying) {
      TimerManager.start("presence_warning", 2, function () {
        if (PresenceService.state !== STATES.PRESENCE.VACANT) {
          PresenceService.enterWarning();
        }
      });
      return;
    }
    this.state = STATES.PRESENCE.WARNING;
    logEvent("Presence", "Entering 10s Pre-Vacancy Warning Flash");
    StateRestorer.save();

    let togglePulse = false;
    if (SpotlightService.state === STATES.LIGHT.ON) {
      LocalRpc.call("Switch.Set", { id: CONFIG.swLight, on: false });
      TimerManager.interval("pulse_toggle", 1.0, function () {
        togglePulse = !togglePulse;
        LocalRpc.call("Switch.Set", { id: CONFIG.swLight, on: togglePulse });
      });
    } else if (AmbienceService.state === STATES.LIGHT.ON) {
      // If downlights are off, pulse the plinth strip at current dim level
      let activeBrightness = AmbienceService.currentBrightness;
      TimerManager.interval("pulse_toggle", 1.0, function () {
        togglePulse = !togglePulse;
        AmbienceService.set(togglePulse, activeBrightness);
      });
    }

    TimerManager.start("presence_warning", CONFIG.warningTime, function () {
      PresenceService.enterVacant();
    });
  },

  enterVacant: function () {
    this.state = STATES.PRESENCE.VACANT;
    TimerManager.cancel("pulse_toggle");
    TimerManager.cancel("vacant_light_guard");
    if (StateRestorer.snapshot) {
      StateRestorer.snapshot.ts = TimerManager.nowSec();
    }
    logEvent("Presence", "Room Cleared -> Vacant");

    SpotlightService.set(false);
    AmbienceService.set(false);
    MirrorService.set(false);

    // Stop manual/odor fan runs upon vacancy (humidity extraction keeps running if active)
    if (FanService.state === STATES.FAN.ON_MANUAL) {
      FanService.requestOff("Vacancy");
    }
  }
};

// ========================================================================
// 9. HUMIDITY SERVICE (With Anti-Creep Baseline Freeze)
// ========================================================================

const HumidityService = {
  ema: 55.0,
  isSpiking: false,
  lastProcessTs: 0,

  update: function (currentHum) {
    let now = TimerManager.nowMs();
    if ((now - this.lastProcessTs) < 5000) return;
    this.lastProcessTs = now;

    // Run fan watchdog checks on each sensor update
    let now_ts = Math.floor(Date.now() / 1000);
    FanService.checkWatchdog(now_ts);

    // ANTI-CREEP BASELINE LOCK:
    // Freeze EMA baseline updates while extraction is running.
    // The baseline stays locked at the true pre-shower dry room level!
    if (FanService.state !== STATES.FAN.ON_HUM) {
      let a = CONFIG.emaAlpha;
      this.ema = (a * currentHum) + ((1 - a) * this.ema);
    }

    let trigThreshold = this.ema + CONFIG.trigOffsetHum;
    let stopThreshold = this.ema + CONFIG.stopOffsetHum;

    if (currentHum > trigThreshold) {
      this.isSpiking = true;
      FanService.requestOn("HumiditySpike", stopThreshold);
    } else if (currentHum <= stopThreshold) {
      // ONLY request turn-off if humidity was actually spiking or fan is in humidity mode!
      // NEVER interfere with manual or odor clearance runs!
      if (this.isSpiking || FanService.state === STATES.FAN.ON_HUM) {
        this.isSpiking = false;
        FanService.requestOff("TargetReached");
      }
    }
  }
};

// ========================================================================
// 10. THERMOSTAT SERVICE (Heated Towel Rail with Night Quiet Hours)
// ========================================================================

const ThermostatService = {
  isHeating: false,
  lastCheckTs: 0,
  lastKeepAliveTs: 0,

  update: function (currentTemp) {
    let now = TimerManager.nowMs();
    if ((now - this.lastCheckTs) < 30000) return; // Evaluate at most every 30 seconds
    this.lastCheckTs = now;

    // Check Quiet Hours: Suppress towel rail heating during sleeping hours
    if (isTimeBetween(CONFIG.thermoQuietStart, CONFIG.thermoQuietEnd)) {
      if (this.isHeating) {
        let payload = JSON.stringify({ id: 1, method: "Switch.Set", params: { id: 0, on: false } });
        HttpQueue.post(CONFIG.towelRailIP, payload, function (res, err) {
          if (!err && res && res.code === 200) {
            ThermostatService.isHeating = false;
            ThermostatService.lastKeepAliveTs = 0;
            logEvent("Thermostat", "Quiet Hours active (" + CONFIG.thermoQuietStart + " - " + CONFIG.thermoQuietEnd + "). Turning Towel Rail OFF");
          } else {
            logEvent("Thermostat", "Failed to turn Towel Rail OFF for Quiet Hours: " + err);
          }
        }, "towel_set");
      }
      return;
    }

    let nowSec = TimerManager.nowSec();

    // Normal Daytime: Turn ON towel rail if room temperature drops below setpoint (< 16.0°C)
    if (currentTemp < CONFIG.thermoSetpoint && !this.isHeating) {
      let payload = JSON.stringify({ id: 1, method: "Switch.Set", params: { id: 0, on: true } });
      HttpQueue.post(CONFIG.towelRailIP, payload, function (res, err) {
        if (!err && res && res.code === 200) {
          ThermostatService.isHeating = true;
          ThermostatService.lastKeepAliveTs = TimerManager.nowSec();
          logEvent("Thermostat", "Temp (" + currentTemp.toFixed(1) + "°C) < Setpoint (" + CONFIG.thermoSetpoint + "°C). Turning Towel Rail ON");
        } else {
          logEvent("Thermostat", "Towel rail ON failed (will retry after backoff)");
        }
      }, "towel_set");
    }
    // Turn OFF when room recovers past setpoint + hysteresis (>= 18.0°C)
    else if (currentTemp >= (CONFIG.thermoSetpoint + CONFIG.thermoHyst) && this.isHeating) {
      let payload = JSON.stringify({ id: 1, method: "Switch.Set", params: { id: 0, on: false } });
      HttpQueue.post(CONFIG.towelRailIP, payload, function (res, err) {
        if (!err && res && res.code === 200) {
          ThermostatService.isHeating = false;
          ThermostatService.lastKeepAliveTs = 0;
          logEvent("Thermostat", "Temp (" + currentTemp.toFixed(1) + "°C) recovered. Turning Towel Rail OFF");
        } else {
          logEvent("Thermostat", "Failed to turn Towel Rail OFF: " + err);
        }
      }, "towel_set");
    }
    // Keep-alive refresh across full heating & hysteresis band: resets Mini's 1-hour safety timer
    else if (this.isHeating && (nowSec - this.lastKeepAliveTs) >= CONFIG.thermoKeepAliveInterval) {
      let payload = JSON.stringify({ id: 1, method: "Switch.Set", params: { id: 0, on: true } });
      HttpQueue.post(CONFIG.towelRailIP, payload, function (res, err) {
        if (!err && res && res.code === 200) {
          ThermostatService.lastKeepAliveTs = TimerManager.nowSec();
          logEvent("Thermostat", "Keep-alive pulse to Towel Rail (resets 1h hardware safety timer)");
        }
      }, "towel_set");
    }
  }
};

// ========================================================================
// 11. EXTRACTOR FAN SERVICE (FSM & Quiet Mode Watchdog)
// ========================================================================

const FanService = {
  state: STATES.FAN.OFF,
  startTime: 0,
  targetHum: 0,
  blockUntilTs: 0,
  pendingOffTs: 0,

  isBlocked: function (now_ts) {
    if (!this.blockUntilTs) return false;
    if (now_ts < 1700000000) return true; // Clock not yet SNTP-synced; preserve KVS quiet block
    if (this.blockUntilTs > (now_ts + 86400)) { // Watchdog for RTC jump
      this.blockUntilTs = 0;
      writeKVS("auto_block_ts", 0);
      return false;
    }
    if (now_ts >= this.blockUntilTs) {
      this.blockUntilTs = 0;
      writeKVS("auto_block_ts", 0);
      if (this.state === STATES.FAN.OFF_BLOCKED) {
        this._transition(STATES.FAN.OFF, "Quiet Block Expired");
      }
      return false;
    }
    return true;
  },

  checkWatchdog: function (now_ts) {
    // 1. Quiet block expiry check (wall-clock timestamp persisted in KVS)
    this.isBlocked(now_ts);

    let monoSec = TimerManager.nowSec();

    // 2. Overrun / MinRun Pending Off check (monotonic fail-safe for long timers)
    if (this.pendingOffTs > 0 && (this.state === STATES.FAN.OFF_PENDING || this.state === STATES.FAN.ON_MANUAL)) {
      if (monoSec >= this.pendingOffTs) {
        this.pendingOffTs = 0;
        this._transition(STATES.FAN.OFF, "Overrun/MinRun Complete (Watchdog)");
        return;
      }
    }

    // 3. Max runtime safety cutoff (2h, monotonic)
    if ((this.state === STATES.FAN.ON_HUM || this.state === STATES.FAN.ON_MANUAL) && this.startTime > 0) {
      if ((monoSec - this.startTime) >= CONFIG.fanMaxRun) {
        this._transition(STATES.FAN.OFF, "Max Runtime Cutoff (2h)");
      }
    }
  },

  requestOn: function (reason, targetVal) {
    let now_ts = Math.floor(Date.now() / 1000);
    let monoSec = TimerManager.nowSec();
    this.pendingOffTs = 0;

    if (reason === "HumiditySpike") {
      if (this.isBlocked(now_ts)) {
        logEvent("Fan", "Extraction blocked by manual quiet mode until " + this.blockUntilTs);
        return;
      }

      this.targetHum = targetVal || (HumidityService.ema + CONFIG.stopOffsetHum);
      TimerManager.cancel("fan_off");
      this._transition(STATES.FAN.ON_HUM, "Shower Spike (Target: " + this.targetHum.toFixed(1) + "%)");
    }
    else if (reason === "Manual" || reason === "OdorClearance") {
      this.targetHum = 0;
      TimerManager.cancel("fan_off");
      this._transition(STATES.FAN.ON_MANUAL, reason);

      // If forced on while room is vacant, run for manual overrun
      if (PresenceService.state === STATES.PRESENCE.VACANT) {
        let overrun = CONFIG.fanManualOverrun || CONFIG.fanMinRun;
        this.pendingOffTs = monoSec + overrun;
        TimerManager.start("fan_off", overrun, function () {
          FanService._transition(STATES.FAN.OFF, "Vacant Manual Overrun Complete");
        });
      }
    }
  },

  requestOff: function (reason) {
    if (reason === "TargetReached") {
      // TargetReached ONLY applies to humidity extraction!
      if (this.state !== STATES.FAN.ON_HUM) return;

      let monoSec = TimerManager.nowSec();
      let runtime = monoSec - this.startTime;

      if (runtime >= CONFIG.fanMinRun) {
        this.pendingOffTs = 0;
        this._transition(STATES.FAN.OFF, reason);
      } else {
        // Enforce 10-minute minimum drying period
        let remaining = CONFIG.fanMinRun - runtime;
        logEvent("Fan", "Target reached, but honoring MinRun (" + remaining + "s left)");
        this.pendingOffTs = monoSec + remaining;
        this._transition(STATES.FAN.OFF_PENDING, "MinRun Wait");

        TimerManager.start("fan_off", remaining, function () {
          FanService._transition(STATES.FAN.OFF, "MinRun Complete");
        });
      }
    } else if (reason === "Vacancy") {
      // Vacancy ONLY stops manual / odor clearance runs
      if (this.state !== STATES.FAN.ON_MANUAL) return;

      let minRun = CONFIG.fanManualOverrun || CONFIG.fanMinRun;
      let monoSec = TimerManager.nowSec();
      logEvent("Fan", "Vacancy occurred; running manual/odor overrun (" + minRun + "s)");
      this.pendingOffTs = monoSec + minRun;
      this._transition(STATES.FAN.OFF_PENDING, "Manual Overrun");

      TimerManager.start("fan_off", minRun, function () {
        FanService._transition(STATES.FAN.OFF, "Overrun Complete");
      });
    } else {
      // Explicit manual/app override
      this.pendingOffTs = 0;
      this._transition(STATES.FAN.OFF, reason);
    }
  },

  forceBlock: function () {
    let now_ts = Math.floor(Date.now() / 1000);
    this.blockUntilTs = now_ts + CONFIG.fanBlockTime;
    this.targetHum = 0;
    this.pendingOffTs = 0;
    TimerManager.cancel("fan_off");
    this._transition(STATES.FAN.OFF_BLOCKED, "Double Pull (30m Quiet Block)");
    writeKVS("auto_block_ts", this.blockUntilTs);
  },

  _transition: function (newState, reason) {
    if (this.state === newState) return;
    if (newState === STATES.FAN.OFF) {
      this.pendingOffTs = 0;
    }
    logEvent("Fan", "Transition: " + this.state + " -> " + newState + " (" + reason + ")");
    this.state = newState;

    if (newState === STATES.FAN.ON_HUM || newState === STATES.FAN.ON_MANUAL) {
      LocalRpc.call("Switch.Set", { id: CONFIG.swFan, on: true });
      if (!this.startTime) this.startTime = TimerManager.nowSec();
    } else if (newState === STATES.FAN.OFF || newState === STATES.FAN.OFF_BLOCKED) {
      LocalRpc.call("Switch.Set", { id: CONFIG.swFan, on: false });
      this.startTime = 0;
      this.targetHum = 0;
      TimerManager.cancel("fan_off");
    }
  },

  handleEvent: function (isOn) {
    if (isOn && (this.state === STATES.FAN.OFF || this.state === STATES.FAN.OFF_BLOCKED)) {
      if (this.state === STATES.FAN.OFF_BLOCKED) {
        this.blockUntilTs = 0;
        writeKVS("auto_block_ts", 0);
      }
      this.requestOn("Manual");
    } else if (!isOn && this.state !== STATES.FAN.OFF && this.state !== STATES.FAN.OFF_BLOCKED) {
      this._transition(STATES.FAN.OFF, "App Override OFF");
    }
  }
};

// ========================================================================
// 12. VISUAL ALERT & SCENE ENGINE (Declarative Patterns with Custom Brightness)
// ========================================================================

const AlertService = {
  isPlaying: false,
  userToggledLight: false,

  trigger: function (patternName) {
    if (this.isPlaying) return;
    let selectedPattern = PATTERNS[patternName] || PATTERNS.doorbell;

    this.isPlaying = true;
    this.userToggledLight = false;
    logEvent("Alert", "Playing Visual Scene: " + patternName + " (repeat: " + selectedPattern.repeat + ")");

    // 1. Snapshot active room lighting and plinth brightness
    let preDownlightOn = (SpotlightService.state === STATES.LIGHT.ON);
    let prePlinthOn = (AmbienceService.state === STATES.LIGHT.ON);
    let prePlinthBrightness = AmbienceService.currentBrightness;
    let alertTransition = (typeof selectedPattern.plinthTransition === "number") ? selectedPattern.plinthTransition : 0.0;

    // 2. Build flat execution sequence based on repeat count
    let sequence = [];
    for (let r = 0; r < selectedPattern.repeat; r++) {
      for (let s = 0; s < selectedPattern.steps.length; s++) {
        sequence.push(selectedPattern.steps[s]);
      }
    }

    // 3. Step through sequence using inline transition_duration (zero flash writes)
    let stepIndex = 0;
    TimerManager.interval("alert_runner", selectedPattern.intervalSec, function () {
      if (stepIndex < sequence.length) {
        let step = sequence[stepIndex];

        // Downlights control
        if (typeof step.light !== "undefined") {
          LocalRpc.call("Switch.Set", { id: CONFIG.swLight, on: step.light });
        }

        // Plinth control with optional explicit brightness override
        if (typeof step.plinth !== "undefined") {
          if (typeof step.plinth === "boolean") {
            AmbienceService.set(step.plinth, null, alertTransition);
          } else if (typeof step.plinth === "object") {
            AmbienceService.set(step.plinth.on, step.plinth.brightness, alertTransition);
          }
        }
        stepIndex++;
      } else {
        // Sequence Complete: Restore normal fade duration & state matching current occupancy
        TimerManager.cancel("alert_runner");
        logEvent("Alert", "Scene finished. Restoring normal fade (" + CONFIG.plinthNormalTransition + "s) & lighting.");

        if (PresenceService.state === STATES.PRESENCE.VACANT) {
          if (!AlertService.userToggledLight) {
            SpotlightService.set(false);
          }
          AmbienceService.set(false, null, CONFIG.plinthNormalTransition);
        } else if (PresenceService.state === STATES.PRESENCE.PRESENT) {
          if (!AlertService.userToggledLight) {
            SpotlightService.set(preDownlightOn);
          }
          AmbienceService.set(true, null, CONFIG.plinthNormalTransition);
        } else {
          if (!AlertService.userToggledLight) {
            SpotlightService.set(preDownlightOn);
          }
          AmbienceService.set(prePlinthOn, prePlinthBrightness, CONFIG.plinthNormalTransition);
        }

        TimerManager.start("alert_cooldown", 1, function () {
          AlertService.isPlaying = false;
          AlertService.userToggledLight = false;
        });
      }
    });
  }
};

function parseQueryParam(queryStr, key) {
  if (!queryStr || typeof queryStr !== "string") return "";
  let parts = queryStr.split("&");
  for (let i = 0; i < parts.length; i++) {
    let kv = parts[i].split("=");
    if (kv[0] === key && kv.length > 1) return kv[1];
  }
  return "";
}

// Register HTTP Endpoints (called after boot settle delay)
function registerEndpoints() {
  if (typeof HTTPServer !== "undefined" && typeof HTTPServer.registerEndpoint === "function") {
    HTTPServer.registerEndpoint("alert", function (req, res) {
      res.headers = [["Content-Type", "application/json"]];
      try {
        let rawPattern = (req && typeof req.query === "string") ? parseQueryParam(req.query, "pattern") : "";
        let pattern = (rawPattern && PATTERNS[rawPattern]) ? rawPattern : "doorbell";
        AlertService.trigger(pattern);
        res.code = 200;
        res.body = JSON.stringify({ success: true, pattern: pattern });
        res.send();
      } catch (e) {
        res.code = 500;
        res.body = JSON.stringify({ error: "" + e });
        res.send();
      }
    });
    logEvent("System", "Registered HTTP Endpoint: /script/1/alert");

    HTTPServer.registerEndpoint("status", function (req, res) {
      res.headers = [["Content-Type", "application/json"]];
      try {
        let now_ts = Math.floor(Date.now() / 1000);
        let monoSec = TimerManager.nowSec();

        let fanRuntime = (FanService.startTime > 0 && monoSec >= FanService.startTime) ? (monoSec - FanService.startTime) : 0;
        let blockRemaining = (FanService.blockUntilTs > now_ts) ? (FanService.blockUntilTs - now_ts) : 0;

        let sHum = Shelly.getComponentStatus(CONFIG.humSensor);
        let sTemp = Shelly.getComponentStatus(CONFIG.tempSensor);
        let sBat = Shelly.getComponentStatus(CONFIG.batSensor);

        let curHum = (sHum && typeof sHum.value === "number") ? sHum.value : 0;
        let curTemp = (sTemp && typeof sTemp.value === "number") ? sTemp.value : 0;
        let curBat = (sBat && typeof sBat.value === "number") ? sBat.value : 0;

        let trigHum = HumidityService.ema + CONFIG.trigOffsetHum;
        let stopHum = HumidityService.ema + CONFIG.stopOffsetHum;

        let summary = PresenceService.state;
        if (FanService.state === STATES.FAN.ON_HUM) {
          summary += " | Shower Drying (Target: " + stopHum.toFixed(1) + "%)";
        } else if (FanService.state === STATES.FAN.ON_MANUAL) {
          summary += " | Fan Manual/Odor Running";
        } else if (FanService.state === STATES.FAN.OFF_PENDING) {
          summary += " | Fan Overrun Active";
        } else if (FanService.state === STATES.FAN.OFF_BLOCKED) {
          summary += " | Fan Quiet Block (" + Math.ceil(blockRemaining / 60) + "m left)";
        } else {
          summary += " | Idle";
        }

        let report = {
          presence: {
            state: PresenceService.state
          },
          fan: {
            state: FanService.state,
            runtime_sec: fanRuntime,
            blocked: (blockRemaining > 0),
            block_remaining_sec: blockRemaining,
            target_humidity: FanService.targetHum
          },
          humidity: {
            current: curHum,
            ema_baseline: Math.round(HumidityService.ema * 10) / 10,
            trig_threshold: Math.round(trigHum * 10) / 10,
            stop_threshold: Math.round(stopHum * 10) / 10,
            is_spiking: HumidityService.isSpiking
          },
          lighting: {
            downlights: (SpotlightService.state === STATES.LIGHT.ON),
            ambience: (AmbienceService.state === STATES.LIGHT.ON),
            plinth_brightness: AmbienceService.currentBrightness,
            night_mode: AmbienceService.isNightMode(),
            solar_night: AmbienceService.solarNight
          },
          thermostat: {
            heating: ThermostatService.isHeating,
            current_temp: curTemp,
            setpoint: CONFIG.thermoSetpoint
          },
          battery_pct: curBat,
          summary: summary
        };

        res.code = 200;
        res.body = JSON.stringify(report);
        res.send();
      } catch (e) {
        res.code = 500;
        res.body = JSON.stringify({ error: "" + e });
        res.send();
      }
    });
    logEvent("System", "Registered HTTP Endpoint: /script/1/status");
  }
}

// ========================================================================
// 13. PULL CORD SERVICE (Physical Contact Decoder)
// ========================================================================

const PullCordService = {
  lastEventTs: 0,
  gestureActive: false,
  cooldownUntilTs: 0,

  handlePull: function () {
    let now = TimerManager.nowMs();

    // 1. Debounce rapid contact chatter / mechanical switch bounce (< 150ms)
    if ((now - this.lastEventTs) < 150) return;
    this.lastEventTs = now;

    // 2. Cooldown period after completed gesture (swallows trailing bounce or multi-tugs)
    if (now < this.cooldownUntilTs) return;

    if (!this.gestureActive) {
      // FIRST PULL:
      this.gestureActive = true;

      let cancelledWarning = false;
      if (PresenceService.state === STATES.PRESENCE.WARNING) {
        TimerManager.cancel("presence_warning");
        TimerManager.cancel("pulse_toggle");
        StateRestorer.snapshot = null;
        PresenceService.state = STATES.PRESENCE.VACANT;
        cancelledWarning = true;
        logEvent("PullCord", "Cancelled pre-vacancy warning flash");
      }

      if (AlertService.isPlaying) {
        AlertService.userToggledLight = true;
      }

      // Switch downlights on/off immediately
      SpotlightService.toggle();

      if (cancelledWarning && SpotlightService.state === STATES.LIGHT.OFF) {
        AmbienceService.set(false);
        MirrorService.set(false);
        if (FanService.state === STATES.FAN.ON_MANUAL) {
          FanService.requestOff("Vacancy");
        }
      }

      // Arm gesture window timer
      TimerManager.start("pull_gesture", CONFIG.doublePullGap / 1000, function () {
        // Single Pull Confirmed: timer expired with no second pull
        PullCordService.gestureActive = false;
        logEvent("PullCord", "Single Pull Confirmed (Downlights Toggled)");
      });

    } else {
      // SECOND PULL (within doublePullGap):
      TimerManager.cancel("pull_gesture");
      this.gestureActive = false;

      // Double Pull Confirmed: Leave downlights as toggled, toggle fan / quiet block
      if (FanService.state === STATES.FAN.OFF || FanService.state === STATES.FAN.OFF_BLOCKED) {
        if (FanService.state === STATES.FAN.OFF_BLOCKED) {
          FanService.blockUntilTs = 0;
          writeKVS("auto_block_ts", 0);
        }
        logEvent("PullCord", "Double Pull: Fan ON");
        FanService.requestOn("Manual");
      } else {
        logEvent("PullCord", "Double Pull: Fan OFF (30m Quiet Block)");
        FanService.forceBlock();
      }

      // 400ms cooldown to swallow extra bounce or multi-tugs
      this.cooldownUntilTs = now + 400;
    }
  }
};

// ========================================================================
// 14. EVENT DISPATCHER
// ========================================================================

Shelly.addStatusHandler(function (event) {
  try {
    // Environmental Sensor Telemetry (BLU H&T Display) - per-component delta dispatch
    if (event.component === CONFIG.humSensor && event.delta && typeof event.delta.value === "number") {
      HumidityService.update(event.delta.value);
    }
    if (event.component === CONFIG.tempSensor && event.delta && typeof event.delta.value === "number") {
      ThermostatService.update(event.delta.value);
    }
    if (event.component === CONFIG.lightSensor && event.delta && typeof event.delta.value === "boolean") {
      AmbienceService.updateBackgroundLight(event.delta.value);
    }
    if (event.component === CONFIG.batSensor && event.delta && typeof event.delta.value === "number") {
      if (event.delta.value < 20) {
        logEvent("System", "WARNING: BLU H&T Battery Low (" + event.delta.value + "%)");
      }
    }

    // mmWave Occupancy Sensor (Input 1)
    if (event.component === CONFIG.inputPIR && typeof event.delta.state !== "undefined") {
      PresenceService.update(event.delta.state);
    }

    // Physical Pull Cord (Input 0)
    if (event.component === CONFIG.inputPull && typeof event.delta.state !== "undefined") {
      PullCordService.handlePull();
    }

    // Relay 0 Echo
    if (event.component === "switch:" + CONFIG.swLight && typeof event.delta.output !== "undefined") {
      SpotlightService.handleEvent(event.delta.output);
    }

    // Relay 1 Echo
    if (event.component === "switch:" + CONFIG.swFan && typeof event.delta.output !== "undefined") {
      FanService.handleEvent(event.delta.output);
    }
  } catch (e) {
    logEvent("Dispatcher", "Unhandled error in status handler: " + e);
  }
});

// ========================================================================
// 15. BOOTSTRAP INITIALIZATION
// ========================================================================

function init() {
  try {
    logEvent("System", "Central Bathroom Controller V3 Online (Complete Service Architecture)");

    // Seed initial physical relay states FIRST so ambient light baseline isn't poisoned by active downlights
    let lightCheck = Shelly.getComponentStatus("switch:" + CONFIG.swLight);
    if (lightCheck) SpotlightService.state = lightCheck.output ? STATES.LIGHT.ON : STATES.LIGHT.OFF;

    let fanCheck = Shelly.getComponentStatus("switch:" + CONFIG.swFan);
    if (fanCheck && fanCheck.output) {
      FanService.state = STATES.FAN.ON_MANUAL;
      FanService.startTime = TimerManager.nowSec();
    }

    // Initial read of light sensor only when downlights are OFF
    if (SpotlightService.state === STATES.LIGHT.OFF) {
      let sLight = Shelly.getComponentStatus(CONFIG.lightSensor);
      if (sLight && typeof sLight.value === "boolean") {
        AmbienceService.lastBackgroundDark = !sLight.value;
      }
    }

    // Initial read of battery sensor
    let sBat = Shelly.getComponentStatus(CONFIG.batSensor);
    if (sBat && typeof sBat.value === "number") {
      logEvent("System", "BLU H&T Battery Level: " + sBat.value + "%");
    }

    // Initial read of humidity sensor to seed EMA baseline
    let sHum = Shelly.getComponentStatus(CONFIG.humSensor);
    if (sHum && typeof sHum.value === "number") {
      HumidityService.ema = sHum.value;
      logEvent("Humidity", "Initialized EMA from current sensor: " + sHum.value + "%");
    }

    // Defer HTTP endpoints, KVS loads, peer seeding, and boot occupancy check by 3s
    TimerManager.start("boot_init", 3, function () {
      registerEndpoints();

      LocalRpc.call("KVS.Get", { key: "solar_night" }, function (res, errCode) {
        if (!errCode && res && typeof res.value === "boolean") {
          AmbienceService.solarNight = res.value;
          logEvent("Ambience", "Loaded astronomical solar_night from KVS: " + res.value);
        }
      });

      LocalRpc.call("KVS.Get", { key: "auto_block_ts" }, function (res, errCode) {
        if (!errCode && res && typeof res.value === "number") {
          FanService.blockUntilTs = res.value;
          let now_ts = Math.floor(Date.now() / 1000);
          if ((now_ts < 1700000000 && res.value > 0) || (now_ts >= 1700000000 && res.value > now_ts)) {
            if (FanService.state === STATES.FAN.OFF) {
              FanService.state = STATES.FAN.OFF_BLOCKED;
            }
          }
          logEvent("Fan", "Loaded auto_block_ts from KVS: " + res.value);
        }
      });

      // Seed towel rail heating state on boot if reachable
      let towelQuery = JSON.stringify({ id: 1, method: "Switch.GetStatus", params: { id: 0 } });
      HttpQueue.post(CONFIG.towelRailIP, towelQuery, function (res, err) {
        if (!err && res && res.code === 200 && res.body) {
          try {
            let parsed = JSON.parse(res.body);
            if (parsed && parsed.result && parsed.result.output === true) {
              ThermostatService.isHeating = true;
              ThermostatService.lastKeepAliveTs = TimerManager.nowSec();
              logEvent("Thermostat", "Seeded towel rail ON on boot");
            }
          } catch (e) {}
        }
      }, "towel_init");

      let pirCheck = Shelly.getComponentStatus(CONFIG.inputPIR);
      if (pirCheck && pirCheck.state === true && PresenceService.state === STATES.PRESENCE.VACANT) {
        logEvent("Presence", "Occupancy detected on boot initialization -> Engaging Presence");
        PresenceService.update(true);
      } else if (PresenceService.state === STATES.PRESENCE.VACANT) {
        if (SpotlightService.state === STATES.LIGHT.ON) {
          SpotlightService.armVacantGuard();
        }
        if (FanService.state === STATES.FAN.ON_MANUAL && FanService.pendingOffTs === 0) {
          let overrun = CONFIG.fanManualOverrun || CONFIG.fanMinRun;
          FanService.pendingOffTs = TimerManager.nowSec() + overrun;
          TimerManager.start("fan_off", overrun, function () {
            FanService._transition(STATES.FAN.OFF, "Boot Vacant Fan Overrun Complete");
          });
          logEvent("Fan", "Booted ON while vacant -> armed " + overrun + "s overrun");
        }
      }
    });

    // Recurring 10-second watchdog tick: failsafe for fan overrun, max runtime, quiet blocks, and steady-temp thermostat
    TimerManager.interval("watchdog", 10, function () {
      let now_ts = Math.floor(Date.now() / 1000);
      FanService.checkWatchdog(now_ts);
      let sTemp = Shelly.getComponentStatus(CONFIG.tempSensor);
      if (sTemp && typeof sTemp.value === "number") {
        ThermostatService.update(sTemp.value);
      }
    });
  } catch (e) {
    logEvent("System", "Fatal bootstrap error caught: " + e);
  }
}

init();
