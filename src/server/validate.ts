// Checks messages from viewers before they reach the simulation. Anything that doesn't match
// the protocol exactly is dropped, so a bad or hostile client can't crash the host.
import { ACCEPTS } from '../sim/commands';
import { INCIDENT_KINDS, type IncidentKind } from '../sim/incidents';
import { GUARD_DOORS } from '../sim/guards';
import { ODDITY_KINDS, type OddityKind } from '../sim/oddities';
import type { Command, ToHost } from '../sim/protocol';
import { WARNING_COMMANDS, type WarningCommand } from '../sim/warnings';
import { LIGHTINGS, type SceneState, SHIFTS } from '../sim/types';

const MAX_ORIGIN = 64;
const MAX_TARGET = 64;
const MAX_MESSAGE = 120;
const MAX_REF = 200;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function parseToHost(text: string): ToHost | null {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(msg)) return null;
  switch (msg.type) {
    case 'command': {
      const command = parseCommand(msg.command);
      if (!command) return null;
      const origin = typeof msg.origin === 'string' && msg.origin.trim() ? msg.origin.trim().slice(0, MAX_ORIGIN) : 'viewer';
      return { type: 'command', command, origin };
    }
    case 'snapshot':
      return { type: 'snapshot' };
    case 'catchai':
      return typeof msg.enabled === 'boolean' ? { type: 'catchai', enabled: msg.enabled } : null;
    default:
      return null;
  }
}

/** A warning as it comes in, over the WebSocket or the API: checked and tidied, or what is wrong with it. */
export function parseWarning(c: unknown): { command: WarningCommand; station: string; message?: string; ref?: string } | { error: string } {
  if (!isObj(c)) return { error: 'the body must be a JSON object' };
  if (!(WARNING_COMMANDS as readonly unknown[]).includes(c.command)) return { error: `command must be one of: ${WARNING_COMMANDS.join(', ')}` };
  if (typeof c.station !== 'string' || !c.station || c.station.length > MAX_TARGET) return { error: 'station must be a station id, e.g. "EM40"' };
  for (const [key, max] of [['message', MAX_MESSAGE], ['ref', MAX_REF]] as const) {
    if (c[key] !== undefined && (typeof c[key] !== 'string' || c[key].length > max)) return { error: `${key} must be text of at most ${max} characters` };
  }
  // Shown on one line, so no line breaks or other control characters.
  const message = ((c.message as string | undefined) ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return { command: c.command as WarningCommand, station: c.station, ...(message ? { message } : {}), ...(c.ref ? { ref: c.ref as string } : {}) };
}

function parseCommand(c: unknown): Command | null {
  if (!isObj(c) || typeof c.type !== 'string' || !Object.hasOwn(ACCEPTS, c.type)) return null;
  switch (c.type) {
    case 'speed':
      return finite(c.percent) ? { type: 'speed', percent: c.percent } : null;
    case 'batchSize':
      return finite(c.size) && c.size >= 1 && c.size <= 1_000_000 ? { type: 'batchSize', size: c.size } : null;
    case 'autoBatch':
      return typeof c.on === 'boolean' ? { type: 'autoBatch', on: c.on } : null;
    case 'fault':
      return typeof c.target === 'string' && c.target.length <= MAX_TARGET ? { type: 'fault', target: c.target } : null;
    case 'incident': {
      if (!(INCIDENT_KINDS as readonly unknown[]).includes(c.kind)) return null;
      if (c.station !== undefined && (typeof c.station !== 'string' || c.station.length > MAX_TARGET)) return null;
      if (c.seconds !== undefined && !(finite(c.seconds) && c.seconds >= 10 && c.seconds <= 86_400)) return null;
      return {
        type: 'incident',
        kind: c.kind as IncidentKind,
        ...(c.station ? { station: c.station as string } : {}),
        ...(c.seconds !== undefined ? { seconds: c.seconds as number } : {}),
      };
    }
    case 'incidents':
      return typeof c.natural === 'boolean' ? { type: 'incidents', natural: c.natural } : null;
    case 'warn': {
      const w = parseWarning(c);
      return 'error' in w ? null : { type: 'warn', command: w.command, station: w.station, ...(w.message ? { message: w.message } : {}) };
    }
    case 'cancelWarning':
      return Number.isSafeInteger(c.id) ? { type: 'cancelWarning', id: c.id as number } : null;
    case 'oddity':
      if (!(ODDITY_KINDS as readonly unknown[]).includes(c.kind)) return null;
      if (c.station !== undefined && (typeof c.station !== 'string' || c.station.length > MAX_TARGET)) return null;
      return { type: 'oddity', kind: c.kind as OddityKind, ...(c.station ? { station: c.station as string } : {}) };
    case 'oddities':
      return typeof c.natural === 'boolean' ? { type: 'oddities', natural: c.natural } : null;
    case 'maintain':
      if (!GUARD_DOORS.some((d) => d.id === c.door) || (c.job !== 'clean' && c.job !== 'service')) return null;
      return { type: 'maintain', door: c.door as string, job: c.job };
    case 'maintenance':
      return typeof c.planned === 'boolean' ? { type: 'maintenance', planned: c.planned } : null;
    case 'scene': {
      if (c.lighting !== undefined && c.lighting !== 'shift' && !(LIGHTINGS as unknown[]).includes(c.lighting)) return null;
      if (c.shift !== undefined && c.shift !== 'clock' && !(SHIFTS as unknown[]).includes(c.shift)) return null;
      if (c.seed !== undefined && !(finite(c.seed) && Number.isInteger(c.seed) && c.seed >= 0 && c.seed <= 0xffffffff)) return null;
      return {
        type: 'scene',
        ...(c.shift !== undefined ? { shift: c.shift as SceneState['shiftMode'] } : {}),
        ...(c.lighting !== undefined ? { lighting: c.lighting as SceneState['lightingMode'] } : {}),
        ...(c.seed !== undefined ? { seed: c.seed as number } : {}),
      };
    }
    default:
      return { type: c.type as Exclude<Command['type'], 'speed' | 'batchSize' | 'autoBatch' | 'fault' | 'incident' | 'incidents' | 'warn' | 'cancelWarning' | 'oddity' | 'oddities' | 'maintain' | 'maintenance' | 'scene'> };
  }
}
