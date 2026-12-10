// Trial day count must not depend on the Node process time zone. trial_ends_at is a
// TIMESTAMP (no zone) holding CDMX wall time; node-pg turns it into a Date built from
// local components, so each fixture is built AFTER switching process.env.TZ, the way
// node-pg would in that process.
//
// Run with: node --test src/utils/trialDaysTimezone.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../db/pool");
const { mapBusinessSubscription, getTrialDaysRemaining } = require("../services/businessSubscriptionService");
const { getMexicoCityDate, getWallDate } = require("./timezone");
const { me } = require("../controllers/authController");

const ORIGINAL_TZ = process.env.TZ;
test.after(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

// What node-pg returns for TIMESTAMP '<date> <hh:mm>:00' in the current process TZ.
function pgTimestamp(wall) {
  const [date, time] = wall.split(" ");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  return new Date(year, month - 1, day, hour, minute, 0);
}

function stateAt(nowCdmx, trialEndsWall) {
  // "-06:00": Mexico City has had a fixed UTC-6 offset since DST was abolished (Oct 2022).
  const today = getMexicoCityDate(new Date(`${nowCdmx}:00-06:00`));
  const summary = mapBusinessSubscription({ business_id: 1, trial_ends_at: pgTimestamp(trialEndsWall) }, today);
  return [summary.subscription_status, summary.trial_days_remaining, summary.should_block];
}

// [now in CDMX, trial_ends_at (CDMX wall), expected [status, days remaining, should_block]]
const TABLE = [
  // last day of the trial (ends 10:00): active all day
  ["2026-12-09T09:00", "2026-12-09 10:00", ["trial", 1, false]],
  ["2026-12-09T17:59", "2026-12-09 10:00", ["trial", 1, false]],
  ["2026-12-09T18:00", "2026-12-09 10:00", ["trial", 1, false]],
  ["2026-12-09T23:59", "2026-12-09 10:00", ["trial", 1, false]],
  // next day: expired from 00:01 on
  ["2026-12-10T00:01", "2026-12-09 10:00", ["trial_expired", 0, true]],
  ["2026-12-10T17:59", "2026-12-09 10:00", ["trial_expired", 0, true]],
  ["2026-12-10T18:00", "2026-12-09 10:00", ["trial_expired", 0, true]],
  ["2026-12-10T23:59", "2026-12-09 10:00", ["trial_expired", 0, true]],
  // trial ending at 20:00 (the old CDMX-process bug kept it alive all next day)
  ["2026-12-09T10:00", "2026-12-09 20:00", ["trial", 1, false]],
  ["2026-12-09T23:59", "2026-12-09 20:00", ["trial", 1, false]],
  ["2026-12-10T00:01", "2026-12-09 20:00", ["trial_expired", 0, true]],
  ["2026-12-10T12:00", "2026-12-09 20:00", ["trial_expired", 0, true]],
  // the old failing test: ended 24 h ago, checked at 18:05 CDMX
  ["2026-12-09T18:05", "2026-12-08 18:05", ["trial_expired", 0, true]],
  // a week out: remaining days count today
  ["2026-12-02T23:59", "2026-12-09 10:00", ["trial", 8, false]],
  ["2026-12-03T00:01", "2026-12-09 10:00", ["trial", 7, false]],
];

function runTable() {
  return TABLE.map(([now, end]) => stateAt(now, end));
}

for (const tz of ["UTC", "America/Mexico_City", "Asia/Tokyo"]) {
  test(`trial table under TZ=${tz}`, () => {
    process.env.TZ = tz;
    TABLE.forEach(([now, end, expected], index) => {
      assert.deepEqual(stateAt(now, end), expected, `row ${index}: now=${now} end=${end}`);
    });
  });
}

test("same results under TZ=UTC and TZ=America/Mexico_City", () => {
  process.env.TZ = "UTC";
  assert.equal(new Date(2026, 0, 1).getTimezoneOffset(), 0, "runtime TZ switch works");
  const utc = runTable();
  process.env.TZ = "America/Mexico_City";
  assert.equal(new Date(2026, 0, 1).getTimezoneOffset(), 360, "runtime TZ switch works");
  const cdmx = runTable();
  assert.deepEqual(cdmx, utc);
});

test("2022 dates (Mexico still had DST, switch on 2022-04-03) do not shift the count", () => {
  for (const tz of ["UTC", "America/Mexico_City"]) {
    process.env.TZ = tz;
    const end = pgTimestamp("2022-04-03 10:00");
    assert.equal(getTrialDaysRemaining(end, "2022-03-27"), 8, tz);
    assert.equal(getTrialDaysRemaining(end, "2022-04-02"), 2, tz);
    assert.equal(getTrialDaysRemaining(end, "2022-04-03"), 1, tz);
    assert.equal(getTrialDaysRemaining(end, "2022-04-04"), 0, tz);
    // 02:30 did not exist in CDMX that night; the wall date must stay the same.
    assert.equal(getWallDate(pgTimestamp("2022-04-03 02:30")), "2022-04-03", tz);
    assert.equal(getTrialDaysRemaining(pgTimestamp("2022-10-30 01:30"), "2022-10-30"), 1, tz);
  }
});

test("getWallDate: strings, Dates, null and invalid values", () => {
  assert.equal(getWallDate("2026-12-09 10:00:00"), "2026-12-09");
  assert.equal(getWallDate("2026-12-09"), "2026-12-09");
  assert.equal(getWallDate(null), null);
  assert.equal(getWallDate(undefined), null);
  assert.equal(getWallDate("not a date"), null);
  assert.equal(getWallDate(new Date("invalid")), null);
  const invalid = mapBusinessSubscription({ business_id: 1, trial_ends_at: "garbage" }, "2026-12-09");
  assert.equal(invalid.subscription_status, "trial_expired");
  assert.equal(invalid.should_block, true);
  // A Date "today" is read as its CDMX calendar date.
  assert.equal(getTrialDaysRemaining("2026-12-09 10:00:00", new Date("2026-12-10T05:59:00Z")), 1);
  assert.equal(getTrialDaysRemaining("2026-12-09 10:00:00", new Date("2026-12-10T06:01:00Z")), 0);
});

test("/me trial_days_remaining and is_trial match mapBusinessSubscription", async () => {
  const originalQuery = pool.query;
  try {
    for (const tz of ["UTC", "America/Mexico_City"]) {
      process.env.TZ = tz;
      const today = getMexicoCityDate();
      for (const offset of [-2, -1, 0, 1, 6]) {
        const [y, m, d] = today.split("-").map(Number);
        const end = new Date(y, m - 1, d + offset, 12, 0, 0);
        pool.query = async () => ({ rows: [{ plan_name: "Premium", trial_ends_at: end, is_demo: false }] });
        let body;
        const res = { json: (payload) => { body = payload; } };
        await me({ user: { id: 2, role: "admin", business_id: 42 } }, res, (err) => { throw err; });
        const summary = mapBusinessSubscription({ business_id: 42, trial_ends_at: end }, today);
        assert.equal(body.user.trial_days_remaining, summary.trial_days_remaining, `${tz} offset ${offset}`);
        assert.equal(body.user.is_trial, summary.subscription_status === "trial", `${tz} offset ${offset}`);
      }
    }
  } finally {
    pool.query = originalQuery;
  }
});
