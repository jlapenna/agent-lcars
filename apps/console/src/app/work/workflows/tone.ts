import type { StateTone } from '../../ops-primitives';

export function tone(state: string): StateTone {
  if (state === 'done') return 'ok';
  if (['failed', 'expired', 'blocked'].includes(state)) return 'fail';
  if (['waiting', 'parked'].includes(state)) return 'warn';
  return state === 'running' ? 'busy' : 'idle';
}
