/** Normalize raw camera events before json2iob flattens reusable event slots.
 * Alarm type 6 is observed on C560WS; other models need validation.
 */
export interface FaceEvent {
  cameraId: string;
  faceId: string;
  startTime: number;
  endTime: number;
  key: string;
}

export function normalizeFaceEvents(cameraId: string, events: unknown): FaceEvent[] {
  if (!cameraId || !Array.isArray(events)) return [];
  const result = new Map<string, FaceEvent>();
  for (const event of events) {
    if (!event || String(event.alarm_type) !== '6') continue;
    const startTime = Number(event.start_time);
    const endTime = Number(event.end_time ?? startTime);
    if (!Number.isSafeInteger(startTime) || startTime <= 0 ||
        !Number.isSafeInteger(endTime) || endTime < startTime ||
        !Array.isArray(event.event_info)) continue;
    for (const info of event.event_info) {
      const raw = info?.face_id;
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      if (typeof raw === 'number' && !Number.isSafeInteger(raw)) continue;
      const faceId = String(raw);
      if (!/^[0-9]+$/.test(faceId) || /^0+$/.test(faceId)) continue;
      const key = JSON.stringify([cameraId, startTime, faceId]);
      result.set(key, { cameraId, faceId, startTime, endTime, key });
    }
  }
  return [...result.values()].sort((a, b) => a.startTime - b.startTime);
}
