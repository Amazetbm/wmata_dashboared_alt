'use strict';
const { isServiceHours } = require('../../lib/serviceHours');

// Eastern wall-clock → UTC: EST = UTC-5, EDT = UTC-4
describe('isServiceHours (5 AM – 1 AM ET)', () => {
  test.each([
    ['2026-12-02T10:00:00Z', true],   // 05:00 EST — opens
    ['2026-12-02T09:59:00Z', false],  // 04:59 EST
    ['2026-12-03T05:59:00Z', true],   // 00:59 EST
    ['2026-12-03T06:00:00Z', false],  // 01:00 EST — closed
    ['2026-12-03T07:00:00Z', false],  // 02:00 EST
    ['2026-07-01T09:00:00Z', true],   // 05:00 EDT
    ['2026-07-01T08:59:00Z', false],  // 04:59 EDT
    ['2026-07-01T05:00:00Z', false],  // 01:00 EDT
  ])('%s → %s', (iso, expected) => {
    expect(isServiceHours(new Date(iso))).toBe(expected);
  });

  test('spring-forward day (23-hour day): 2026-03-08', () => {
    // 02:00 EST jumps to 03:00 EDT
    expect(isServiceHours(new Date('2026-03-08T06:30:00Z'))).toBe(false); // 01:30 EST
    expect(isServiceHours(new Date('2026-03-08T07:30:00Z'))).toBe(false); // 03:30 EDT
    expect(isServiceHours(new Date('2026-03-08T08:59:00Z'))).toBe(false); // 04:59 EDT
    expect(isServiceHours(new Date('2026-03-08T09:00:00Z'))).toBe(true);  // 05:00 EDT
  });

  test('fall-back day (25-hour day): 2026-11-01', () => {
    expect(isServiceHours(new Date('2026-11-01T04:59:00Z'))).toBe(true);  // 00:59 EDT
    expect(isServiceHours(new Date('2026-11-01T05:30:00Z'))).toBe(false); // 01:30 EDT
    expect(isServiceHours(new Date('2026-11-01T06:30:00Z'))).toBe(false); // 01:30 EST (repeated hour)
    expect(isServiceHours(new Date('2026-11-01T09:59:00Z'))).toBe(false); // 04:59 EST
    expect(isServiceHours(new Date('2026-11-01T10:00:00Z'))).toBe(true);  // 05:00 EST
  });
});
