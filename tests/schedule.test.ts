import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CRON_TAG, SCHEDULE_LABEL, cronLine, describe as describeSchedule, expired, installSchedule, launchdPlist,
  parseDay, parseTime, parseUntil, plistPath, readSchedule, removeSchedule, runScheduled, scheduleStatus,
  stripCron, type Host, type JobSpec,
} from "@/lib/schedule";

// `watchtower schedule`: a weekly sync through launchd (macOS) or cron (Linux).
// Every OS call goes through a fake Host, so nothing here touches the real
// launchd or crontab. The CLI test at the end runs only --dry-run and errors.

const BIN = path.resolve(import.meta.dirname, "..", "bin", "watchtower");

function spec(over: Partial<JobSpec> = {}): JobSpec {
  return {
    weekday: 5, hour: 20, minute: 0, until: "2027-02-01",
    node: "/opt/node/bin/node", script: "/Users/you/Agent-Watchtower/bin/watchtower",
    cwd: "/Users/you/Agent-Watchtower", log: "/Users/you/.watchtower/watchtower-sync.log",
    env: { PATH: "/opt/node/bin:/usr/bin:/bin" },
    ...over,
  };
}

/** A Host that records every call and answers from `answers` (default: success, empty). */
function fakeHost(platform: NodeJS.Platform, answers: Record<string, { status: number; stdout?: string; stderr?: string }> = {}) {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  let crontab: string | null = null;
  const host: Host = {
    platform,
    home: mkdtempSync(path.join(tmpdir(), "wt-schedule-")),
    uid: 501,
    exec(cmd, args, input) {
      calls.push({ cmd, args, input });
      const key = `${cmd} ${args[0]}`;
      if (answers[key]) return { stdout: "", stderr: "", ...answers[key] };
      if (cmd === "crontab" && args[0] === "-l") {
        return crontab === null ? { status: 1, stdout: "", stderr: "crontab: no crontab for you" } : { status: 0, stdout: crontab, stderr: "" };
      }
      if (cmd === "crontab" && args[0] === "-") crontab = input ?? "";
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return { host, calls, crontab: () => crontab, setCrontab: (t: string) => { crontab = t; } };
}

describe("parsing", () => {
  it("reads weekdays by name, abbreviation or number, Sunday as 0 or 7", () => {
    expect(["fri", "Friday", "FRI", "5"].map(parseDay)).toEqual([5, 5, 5, 5]);
    expect(["sun", "0", "7"].map(parseDay)).toEqual([0, 0, 0]);
    expect(() => parseDay("funday")).toThrow(/--day/);
    expect(() => parseDay("8")).toThrow(/--day/);
  });

  it("reads a 24-hour time and refuses anything else", () => {
    expect(parseTime("20:00")).toEqual({ hour: 20, minute: 0 });
    expect(parseTime("7:05")).toEqual({ hour: 7, minute: 5 });
    for (const bad of ["24:00", "20:60", "8pm", "20"]) expect(() => parseTime(bad)).toThrow(/--time/);
  });

  it("takes an end date only if it is a real date after today", () => {
    expect(parseUntil("2027-02-01", "2026-12-01")).toBe("2027-02-01");
    expect(() => parseUntil("2027-02-30", "2026-12-01")).toThrow(/YYYY-MM-DD/);
    expect(() => parseUntil("2026-12-01", "2026-12-01")).toThrow(/not after today/);
  });

  it("expires on the end date itself, not the day before", () => {
    expect(expired("2027-01-31", "2027-02-01")).toBe(false);
    expect(expired("2027-02-01", "2027-02-01")).toBe(true);
    expect(expired("2027-02-05", "2027-02-01")).toBe(true);
    expect(expired("2099-01-01", null)).toBe(false);
  });

  it("describes the schedule in words", () => {
    expect(describeSchedule(spec())).toBe(
      "every Friday at 20:00 local time, until 2027-02-01 (the first run on or after it removes the job)");
    expect(describeSchedule(spec({ weekday: 1, hour: 7, minute: 5, until: null }))).toBe(
      "every Monday at 07:05 local time, until you remove it");
  });
});

describe("the job", () => {
  it("launchd: runs `schedule --run --until` at the chosen weekday and time, in the install directory", () => {
    const p = launchdPlist(spec());
    expect(p).toContain(`<string>${SCHEDULE_LABEL}</string>`);
    expect(p).toMatch(/<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/Users\/you\/Agent-Watchtower\/bin\/watchtower<\/string>\s*<string>schedule<\/string>\s*<string>--run<\/string>\s*<string>--until<\/string>\s*<string>2027-02-01<\/string>/);
    expect(p).toMatch(/<key>WorkingDirectory<\/key>\s*<string>\/Users\/you\/Agent-Watchtower<\/string>/);
    expect(p).toMatch(/<key>PATH<\/key>\s*<string>\/opt\/node\/bin:\/usr\/bin:\/bin<\/string>/);
    expect(readSchedule(p)).toEqual({ weekday: 5, hour: 20, minute: 0, until: "2027-02-01" });
    expect(readSchedule(launchdPlist(spec({ until: null })))).toMatchObject({ until: null });
  });

  it("launchd: escapes XML in paths, and plutil accepts the file", () => {
    const p = launchdPlist(spec({ cwd: "/Users/you/R&D <x>" }));
    expect(p).toContain("/Users/you/R&amp;D &lt;x&gt;");
    if (process.platform === "darwin") {
      const file = path.join(mkdtempSync(path.join(tmpdir(), "wt-plist-")), "job.plist");
      writeFileSync(file, p);
      expect(spawnSync("plutil", ["-lint", file]).status).toBe(0);
    }
  });

  it("cron: one tagged line with the same command, read back to the same schedule", () => {
    const line = cronLine(spec({ weekday: 1, hour: 7, minute: 5 }));
    expect(line.startsWith("5 7 * * 1 cd '/Users/you/Agent-Watchtower' && env PATH='/opt/node/bin:/usr/bin:/bin' ")).toBe(true);
    expect(line).toContain("'schedule' '--run' '--until' '2027-02-01' >> '/Users/you/.watchtower/watchtower-sync.log' 2>&1");
    expect(line.endsWith(CRON_TAG)).toBe(true);
    expect(readSchedule(line)).toEqual({ weekday: 1, hour: 7, minute: 5, until: "2027-02-01" });
    expect(() => cronLine(spec({ cwd: "/tmp/100%" }))).toThrow(/cron line cannot carry/);
  });

  it("cron: stripping removes only Watchtower's line", () => {
    const tab = ["MAILTO=''", "0 1 * * * backup", cronLine(spec()), "30 2 * * 0 other"].join("\n") + "\n";
    expect(stripCron(tab)).toBe("MAILTO=''\n0 1 * * * backup\n30 2 * * 0 other");
  });
});

describe("install, remove and status", () => {
  it("macOS: writes the plist, unloads any old job, loads the new one; installing again replaces it", () => {
    const { host, calls } = fakeHost("darwin");
    installSchedule(spec(), host);
    installSchedule(spec({ hour: 21 }), host);
    expect(readSchedule(readFileSync(plistPath(host.home), "utf8"))).toMatchObject({ hour: 21 });
    expect(calls.map((c) => `${c.cmd} ${c.args.join(" ")}`)).toEqual([
      `launchctl bootout gui/501/${SCHEDULE_LABEL}`,
      `launchctl bootstrap gui/501 ${plistPath(host.home)}`,
      `launchctl bootout gui/501/${SCHEDULE_LABEL}`,
      `launchctl bootstrap gui/501 ${plistPath(host.home)}`,
    ]);
  });

  it("macOS: a failed load is an error, not a silent success", () => {
    const { host } = fakeHost("darwin", { "launchctl bootstrap": { status: 5, stderr: "Bootstrap failed: 5: Input/output error" } });
    expect(() => installSchedule(spec(), host)).toThrow(/launchctl bootstrap failed: Bootstrap failed/);
  });

  it("macOS: remove deletes the plist and unloads the job; status reports both states", () => {
    const { host, calls } = fakeHost("darwin");
    const log = path.join(host.home, "watchtower-sync.log");
    expect(scheduleStatus(host, log)).toMatch(/no scheduled sync/);
    installSchedule(spec({ log }), host);
    writeFileSync(log, "2026-12-04 20:00:01 scheduled sync: start\n{}\n2026-12-04 20:00:41 scheduled sync: done (exit 0)\n");
    const status = scheduleStatus(host, log);
    expect(status).toContain("every Friday at 20:00 local time, until 2027-02-01");
    expect(status).toContain("last: 2026-12-04 20:00:41 scheduled sync: done (exit 0)");
    expect(removeSchedule(host)).toMatch(/removed/);
    expect(existsSync(plistPath(host.home))).toBe(false);
    expect(calls.at(-1)).toMatchObject({ cmd: "launchctl", args: ["bootout", `gui/501/${SCHEDULE_LABEL}`] });
  });

  it("Linux: keeps the rest of the crontab and holds exactly one Watchtower line", () => {
    const f = fakeHost("linux");
    installSchedule(spec(), f.host); // from no crontab at all
    expect(f.crontab()).toBe(`${cronLine(spec())}\n`);
    f.setCrontab(`0 1 * * * backup\n${cronLine(spec())}\n`);
    installSchedule(spec({ hour: 6 }), f.host);
    expect(f.crontab()).toBe(`0 1 * * * backup\n${cronLine(spec({ hour: 6 }))}\n`);
    expect(scheduleStatus(f.host, spec().log)).toContain("every Friday at 06:00");
    removeSchedule(f.host);
    expect(f.crontab()).toBe("0 1 * * * backup\n");
    expect(removeSchedule(f.host)).toMatch(/no scheduled sync/);
  });

  it("other platforms are refused by name", () => {
    expect(() => installSchedule(spec(), fakeHost("win32").host)).toThrow(/macOS \(launchd\) and Linux \(cron\), not win32/);
  });
});

describe("a scheduled run", () => {
  it("syncs before the end date and passes on the sync's exit code", () => {
    const { host } = fakeHost("darwin");
    const lines: string[] = [];
    let synced = 0;
    const code = runScheduled({ until: "2027-02-01", today: "2027-01-29", host, sync: () => (synced++, 1), print: (l) => lines.push(l) });
    expect([code, synced]).toEqual([1, 1]);
    expect(lines.at(-1)).toMatch(/scheduled sync: done \(exit 1\)$/);
  });

  // The boundary day itself is pinned once, in "expires on the end date itself".
  it("past the end date removes the job and does not sync", () => {
    const { host, calls } = fakeHost("darwin");
    installSchedule(spec(), host);
    let synced = 0;
    const code = runScheduled({ until: "2027-02-01", today: "2027-02-05", host, sync: () => (synced++, 0), print: () => {} });
    expect([code, synced]).toEqual([0, 0]);
    expect(existsSync(plistPath(host.home))).toBe(false);
    expect(calls.at(-1)?.args[0]).toBe("bootout");
  });
});

describe("watchtower schedule (CLI)", () => {
  const run = (args: string[], home: string) =>
    spawnSync(process.execPath, [BIN, "schedule", ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });

  it("--dry-run prints the job and writes nothing", () => {
    const home = mkdtempSync(path.join(tmpdir(), "wt-schedule-cli-"));
    const r = run(["--dry-run", "--day", "mon", "--time", "07:30"], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("would schedule sync every Monday at 07:30 local time, until you remove it; nothing was written");
    expect(r.stdout).toContain(process.platform === "darwin" ? "<key>StartCalendarInterval</key>" : CRON_TAG);
    expect(existsSync(path.join(home, "Library"))).toBe(false);
  });

  it("refuses a bad flag with exit 2 and one line", () => {
    const home = mkdtempSync(path.join(tmpdir(), "wt-schedule-cli-"));
    const r = run(["--dry-run", "--time", "25:00"], home);
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe(`watchtower schedule: --time expects a 24-hour HH:MM such as 20:00, got "25:00"`);
  });
});
