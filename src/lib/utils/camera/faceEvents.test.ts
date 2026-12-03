import { strict as assert } from 'node:assert';
import { normalizeFaceEvents } from './faceEvents';

describe('normalizeFaceEvents', () => {
  const event = { alarm_type: 6, start_time: 100, end_time: 120, event_info: [{ face_id: 123 }] };
  it('deduplicates repeated raw events', () => {
    assert.equal(normalizeFaceEvents('camera', [event, event]).length, 1);
  });
  it('does not reuse face IDs from non-face events', () => {
    assert.equal(normalizeFaceEvents('camera', [{ ...event, alarm_type: 2 }]).length, 0);
  });
  it('preserves multiple faces and separate event times', () => {
    assert.equal(normalizeFaceEvents('camera', [
      { ...event, event_info: [{ face_id: 123 }, { face_id: 456 }] },
      { ...event, start_time: 110 },
    ]).length, 3);
  });
  it('rejects malformed face IDs', () => {
    assert.equal(normalizeFaceEvents('camera', [{ ...event, event_info: [{ face_id: 0 }, { face_id: null }] }]).length, 0);
  });
});
