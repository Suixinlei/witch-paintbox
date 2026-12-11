import { createHash, randomUUID } from 'node:crypto';

export function drawTrace(id) {
  return id ? createHash('sha256').update(id).digest('hex').slice(0, 16) : randomUUID();
}

export function logDrawTiming(trace, event, fields = {}) {
  console.info('画匣生图耗时 ' + JSON.stringify({ trace, event, ...fields }));
}
