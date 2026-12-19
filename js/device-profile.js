/**
 * device-profile.js — Centralized TV tuning for the target Samsung model
 */

const OVERRIDE = (typeof window !== 'undefined' && window.__IPTV_DEVICE_PROFILE__) || {};

const BASE = {
  name: 'Samsung 83" SF93',
  model: 'TQ83S91FAEXXC',
  family: 'S91F',
  platformYear: 2025,
  layoutResolution: { width: 1920, height: 1080 },
  panelResolution: { width: 3840, height: 2160 },
  safeArea: { x: 0, y: 0, width: 1920, height: 1080 },
  pip: { x: 1485, y: 100, width: 410, height: 231 },
  panelScale: { x: 2, y: 2 },
  key: {
    navThrottleMs: 65,
    longOkMs: 600
  },
  player: {
    liveMaxBitrate: {
      raw: 25000000,
      hd: 50000000,
      uhd: 100000000,
      uhd8k: 150000000
    },
    pipAdaptiveInfo: 'STARTBITRATE=LOWEST',
    defaultAdaptiveInfo: 'STARTBITRATE=HIGHEST',
    liveAdaptiveInfo: 'STARTBITRATE=AVERAGE',
    lowBufferSeconds: 3,
    lowResumeBufferSeconds: 4,
    highBufferSeconds: 12,
    highResumeBufferSeconds: 15,
    // AVPlay expresa estos valores en segundos, no milisegundos.
    pipBufferSeconds: 3,
    bufferingTimeoutSeconds: 10,
    heavyBufferingTimeoutSeconds: 20,
    pipPreviewDelayMs: 650
  },
  virtualList: {
    imageConcurrency: 4,
    logoPauseAfterNavMs: 180
  }
};

function merge(base, override) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = merge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export const DeviceProfile = Object.freeze(merge(BASE, OVERRIDE));

export function getDisplayRect(mode = 'FULLSCREEN') {
  if (mode === 'PIP') return { ...DeviceProfile.pip };
  return { ...DeviceProfile.safeArea };
}

export function getAdaptiveLimits(kind = 'default') {
  return {
    defaultAdaptiveInfo: DeviceProfile.player.defaultAdaptiveInfo,
    pipAdaptiveInfo: DeviceProfile.player.pipAdaptiveInfo,
    maxBitrate: DeviceProfile.player.liveMaxBitrate[kind] || DeviceProfile.player.liveMaxBitrate.raw
  };
}
