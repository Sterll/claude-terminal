jest.mock('../../src/renderer/utils/fs-async', () => ({ fileExists: jest.fn(async () => true), fsp: { readFile: jest.fn(), writeFile: jest.fn(async () => {}), rename: jest.fn(async () => {}), copyFile: jest.fn(async () => {}), unlink: jest.fn(async () => {}) } }));
const { fsp, fileExists } = require('../../src/renderer/utils/fs-async');
const time = require('../../src/renderer/state/timeTracking.state');

const hour = 3_600_000;
const noon = new Date(); noon.setHours(0, 0, 0, 0);
const start = noon.getTime();
const day = `${noon.getFullYear()}-${String(noon.getMonth() + 1).padStart(2, '0')}-${String(noon.getDate()).padStart(2, '0')}`;
const month = day.slice(0, 7);
const session = (from, to) => ({ startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString(), duration: to - from });
const other = content => fsp.readFile.mockResolvedValue(typeof content === 'string' ? content : JSON.stringify(content));

beforeEach(async () => {
  fileExists.mockResolvedValue(true);
  jest.spyOn(Date, 'now').mockReturnValue(start + 10 * hour);
  time.dataState.set({ version: 3, month, global: { sessions: [session(start + hour, start + 2 * hour)] }, projects: { p1: { sessions: [session(start + 5 * hour, start + 6 * hour)] } } });
  other({ days: { [`mac/${day}`]: { global: [[start + 3 * hour, start + 5 * hour, 2 * hour]], projects: { p1: [[start + 3 * hour, start + 5 * hour, 2 * hour]] } } } });
  await time.loadOtherDevicesTime();
});
afterEach(() => jest.restoreAllMocks());

test('time worked elsewhere adds to every total, in order', () => {
  expect(time.getGlobalTimes().today).toBe(3 * hour);
  expect(time.getProjectTimes('p1')).toEqual({ today: 3 * hour, total: 3 * hour });
  expect(time.getProjectSessions('p1').map(s => s.duration)).toEqual([2 * hour, hour]);
  expect(time.getGlobalTrackingData().sessions).toHaveLength(2);
  expect(time.getOtherDevicesSessions('p1', month)).toHaveLength(1);
  expect(time.getOtherDevicesSessions('p1', '2001-01')).toEqual([]);
});

test('it never enters what this machine saves as its own', () => {
  expect(time.dataState.get().global.sessions).toHaveLength(1);
  expect(time.dataState.get().projects.p1.sessions).toHaveLength(1);
});

test('a broken file keeps the last answer, bad rows are dropped, a missing file means none', async () => {
  other('{"days":'); await time.loadOtherDevicesTime();
  expect(time.getGlobalTimes().today).toBe(3 * hour);
  other({ days: { [`mac/${day}`]: { global: [['x', 1, 1], [start + hour, start, 5], null], projects: { p1: 'no' } } } }); await time.loadOtherDevicesTime();
  expect(time.getGlobalTimes().today).toBe(hour);
  fileExists.mockResolvedValue(false); await time.loadOtherDevicesTime();
  expect(time.getProjectTimes('p1').total).toBe(hour);
});
