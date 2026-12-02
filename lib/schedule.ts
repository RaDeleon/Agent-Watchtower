/**
 * `watchtower schedule`: run `watchtower sync` once a week from the operating
 * system's own scheduler, so Codex, Hermes and the other sources stay current
 * without a dashboard left open. Nothing of Watchtower's runs between syncs.
 *
 *   macOS  a launchd agent, ~/Library/LaunchAgents/agent-watchtower.sync.plist.
 *          A run missed while the Mac sleeps fires when it wakes.
 *   Linux  one line in the user's crontab, tagged `# agent-watchtower.sync`.
 *          cron skips a run the machine is off for.
 *
 * The job runs `watchtower schedule --run [--until <date>]`, which syncs, or,
 * on or after `--until`, removes the job instead. Installing again replaces the
 * job, so re-running `watchtower schedule` with new flags is how it is changed.
 *
 * The job runs in the directory it was installed from, with the same
 * Watchtower environment variables, so it resolves the same config file and
 * database as the command that installed it (as `open` does for `serve`).
 *
 * Every OS call goes through `Host`, so the tests drive install, remove,
 * status and run without touching launchd or cron.
 *
 * Imported by bin/watchtower under plain Node, so relative `.ts` imports only.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCHEDULE_LABEL = "agent-watchtower.sync";
export const CRON_TAG = `# ${SCHEDULE_LABEL}`;
/** Written beside the database: every scheduled run's output. */
export const SYNC_LOG = "watchtower-sync.log";

/** Carried into the job when set, so it reads the same database and install. */
export const PASSED_ENV = ["WATCHTOWER_DB_PATH", "CLAUDE_DIR", "WATCHTOWER_ROLLUP_PATH", "WATCHTOWER_TRANSCRIPTS_DIR"];

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** When the job runs. `weekday` is 0 (Sunday) to 6, as both launchd and cron number it. */
export interface Schedule {
  weekday: number;
  hour: number;
  minute: number;
  /** YYYY-MM-DD: the first run on or after it removes the job. null runs until removed. */
  until: string | null;
}

/** Everything the job needs, resolved at install time. */
export interface JobSpec extends Schedule {
  node: string;
  script: string;
  cwd: string;
  log: string;
  /** PATH first, then any of PASSED_ENV that were set. */
  env: Record<string, string>;
}

/** The OS calls install, remove, status and run make. */
export interface Host {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  exec(cmd: string, args: string[], input?: string): { status: number; stdout: string; stderr: string };
}

export function realHost(): Host {
  return {
    platform: process.platform,
    home: os.homedir(),
    uid: process.getuid ? process.getuid() : 0,
    exec(cmd, args, input) {
      const r = spawnSync(cmd, args, { input, encoding: "utf8" });
      if (r.error) return { status: 127, stdout: "", stderr: String(r.error.message) };
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
}

// --- parsing ---------------------------------------------------------------

/** `fri`, `friday`, `Fri` or 0-7 (0 and 7 are Sunday) → 0-6. */
export function parseDay(s: string): number {
  const t = s.trim().toLowerCase();
  if (/^[0-7]$/.test(t)) return Number(t) % 7;
  const i = DAY_NAMES.findIndex((d) => d.toLowerCase() === t || d.slice(0, 3).toLowerCase() === t);
  if (i === -1) throw new Error(`--day expects a weekday such as fri or friday, got ${JSON.stringify(s)}`);
  return i;
}

/** `HH:MM`, 24-hour. */
export function parseTime(s: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  const hour = m ? Number(m[1]) : NaN;
  const minute = m ? Number(m[2]) : NaN;
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) {
    throw new Error(`--time expects a 24-hour HH:MM such as 20:00, got ${JSON.stringify(s)}`);
  }
  return { hour, minute };
}

/** A real calendar date, YYYY-MM-DD, after `today`. */
export function parseUntil(s: string, today: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  if (!m || !d || d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    throw new Error(`--until expects a date as YYYY-MM-DD, got ${JSON.stringify(s)}`);
  }
  if (m[0] <= today) throw new Error(`--until ${m[0]} is not after today (${today}): the job would remove itself on its first run`);
  return m[0];
}

/** Today in local time, YYYY-MM-DD. */
export function localDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** On or after `until` the job removes itself rather than syncing. */
export function expired(today: string, until: string | null): boolean {
  return until !== null && today >= until;
}

export function describe(s: Schedule): string {
  const at = `${String(s.hour).padStart(2, "0")}:${String(s.minute).padStart(2, "0")}`;
  const end = s.until === null
    ? ", until you remove it"
    : `, until ${s.until} (the first run on or after it removes the job)`;
  return `every ${DAY_NAMES[s.weekday]} at ${at} local time${end}`;
}

// --- the job ---------------------------------------------------------------

/** The first directory on `pathVar` holding an executable `name`, else null. */
export function findOnPath(name: string, pathVar: string): string | null {
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir !== "" && existsSync(path.join(dir, name))) return dir;
  }
  return null;
}

/**
 * The job's PATH: wherever node, sqlite3 and jq were found at install time,
 * then the system directories. launchd and cron start jobs with almost no PATH,
 * and sync needs sqlite3 while the rollup needs jq.
 */
export function jobPath(node: string, pathVar: string): string {
  const dirs = [path.dirname(node)];
  for (const tool of ["sqlite3", "jq"]) {
    const dir = findOnPath(tool, pathVar);
    if (dir === null) throw new Error(`${tool} is not on PATH; scheduled syncs need it`);
    dirs.push(dir);
  }
  dirs.push("/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin");
  return [...new Set(dirs)].join(":");
}

export function jobEnv(node: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { PATH: jobPath(node, env.PATH ?? "") };
  for (const k of PASSED_ENV) if (env[k]) out[k] = env[k] as string;
  return out;
}

export function jobArgs(spec: JobSpec): string[] {
  return [spec.node, spec.script, "schedule", "--run", ...(spec.until === null ? [] : ["--until", spec.until])];
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(spec: JobSpec): string {
  const str = (s: string) => `<string>${xml(s)}</string>`;
  const int = (k: string, n: number) => `      <key>${k}</key>\n      <integer>${n}</integer>`;
  const env = Object.entries(spec.env).map(([k, v]) => `      <key>${xml(k)}</key>\n      ${str(v)}`).join("\n");
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<!-- Written by \`watchtower schedule\`. Change it by running that command again; remove it with \`watchtower schedule --remove\`. -->`,
    `<plist version="1.0">`,
    `  <dict>`,
    `    <key>Label</key>`,
    `    ${str(SCHEDULE_LABEL)}`,
    `    <key>ProgramArguments</key>`,
    `    <array>`,
    ...jobArgs(spec).map((a) => `      ${str(a)}`),
    `    </array>`,
    `    <key>WorkingDirectory</key>`,
    `    ${str(spec.cwd)}`,
    `    <key>EnvironmentVariables</key>`,
    `    <dict>`,
    env,
    `    </dict>`,
    `    <key>StartCalendarInterval</key>`,
    `    <dict>`,
    int("Weekday", spec.weekday),
    int("Hour", spec.hour),
    int("Minute", spec.minute),
    `    </dict>`,
    `    <key>StandardOutPath</key>`,
    `    ${str(spec.log)}`,
    `    <key>StandardErrorPath</key>`,
    `    ${str(spec.log)}`,
    `    <key>ProcessType</key>`,
    `    <string>Background</string>`,
    `  </dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/** Single-quoted for sh. cron gives `%` a meaning of its own, so it is refused. */
function shq(s: string): string {
  if (/[%'\n]/.test(s)) throw new Error(`cannot schedule with ${JSON.stringify(s)}: a cron line cannot carry %, ' or a newline`);
  return `'${s}'`;
}

export function cronLine(spec: JobSpec): string {
  const env = Object.entries(spec.env).map(([k, v]) => `${k}=${shq(v)}`).join(" ");
  const cmd = jobArgs(spec).map(shq).join(" ");
  return `${spec.minute} ${spec.hour} * * ${spec.weekday} cd ${shq(spec.cwd)} && env ${env} ${cmd} >> ${shq(spec.log)} 2>&1 ${CRON_TAG}`;
}

/** The crontab without Watchtower's line. */
export function stripCron(crontab: string): string {
  return crontab.split("\n").filter((l) => !l.endsWith(CRON_TAG)).join("\n").replace(/\n+$/, "");
}

/** The schedule an installed plist or cron line carries, read back for `--status`. */
export function readSchedule(text: string): Schedule | null {
  const until = /--until(?:<\/string>\s*<string>|' ')(\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? null;
  const plistInt = (k: string) => /<key>KEY<\/key>\s*<integer>(\d+)<\/integer>/.source.replace("KEY", k);
  const p = new RegExp(`${plistInt("Weekday")}[\\s\\S]*?${plistInt("Hour")}[\\s\\S]*?${plistInt("Minute")}`).exec(text);
  if (p) return { weekday: Number(p[1]), hour: Number(p[2]), minute: Number(p[3]), until };
  const line = text.split("\n").find((l) => l.endsWith(CRON_TAG));
  const c = line ? /^(\d+) (\d+) \* \* (\d) /.exec(line) : null;
  if (c) return { weekday: Number(c[3]), hour: Number(c[2]), minute: Number(c[1]), until };
  return null;
}

// --- install, remove, status, run ------------------------------------------

export function plistPath(home: string): string {
  return path.join(home, "Library", "LaunchAgents", `${SCHEDULE_LABEL}.plist`);
}

function unsupported(host: Host): Error {
  return new Error(`watchtower schedule supports macOS (launchd) and Linux (cron), not ${host.platform}`);
}

function readCrontab(host: Host): string {
  const r = host.exec("crontab", ["-l"]);
  if (r.status === 0) return r.stdout;
  if (/no crontab/i.test(r.stderr)) return "";
  throw new Error(`crontab -l failed: ${r.stderr.trim() || `exit ${r.status}`}`);
}

function writeCrontab(host: Host, text: string): void {
  const r = host.exec("crontab", ["-"], text === "" ? "" : `${text}\n`);
  if (r.status !== 0) throw new Error(`crontab - failed: ${r.stderr.trim() || `exit ${r.status}`}`);
}

/** Install the job, replacing any earlier one. Returns what to print. */
export function installSchedule(spec: JobSpec, host: Host): string {
  if (host.platform === "darwin") {
    const file = plistPath(host.home);
    mkdirSync(path.dirname(file), { recursive: true });
    host.exec("launchctl", ["bootout", `gui/${host.uid}/${SCHEDULE_LABEL}`]); // none loaded is fine
    writeFileSync(file, launchdPlist(spec));
    const r = host.exec("launchctl", ["bootstrap", `gui/${host.uid}`, file]);
    if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim() || `exit ${r.status}`} (${file} was written)`);
    return `watchtower: scheduled sync ${describe(spec)}\n  job: ${file}\n  log: ${spec.log}`;
  }
  if (host.platform === "linux") {
    const line = cronLine(spec);
    const rest = stripCron(readCrontab(host));
    writeCrontab(host, rest === "" ? line : `${rest}\n${line}`);
    return `watchtower: scheduled sync ${describe(spec)}\n  job: your crontab (crontab -l), the line ending ${CRON_TAG}\n  log: ${spec.log}`;
  }
  throw unsupported(host);
}

/** Remove the job. Returns what to print; removing nothing is not an error. */
export function removeSchedule(host: Host): string {
  if (host.platform === "darwin") {
    const file = plistPath(host.home);
    const had = existsSync(file);
    rmSync(file, { force: true });
    // Last: when the job removes itself, this ends the process running it.
    const r = host.exec("launchctl", ["bootout", `gui/${host.uid}/${SCHEDULE_LABEL}`]);
    return had || r.status === 0 ? `watchtower: removed the scheduled sync (${file})` : "watchtower: no scheduled sync to remove";
  }
  if (host.platform === "linux") {
    const cur = readCrontab(host);
    const rest = stripCron(cur);
    if (rest === cur.replace(/\n+$/, "")) return "watchtower: no scheduled sync to remove";
    writeCrontab(host, rest);
    return "watchtower: removed the scheduled sync from your crontab";
  }
  throw unsupported(host);
}

/** What is installed, and the end of its log. */
export function scheduleStatus(host: Host, log: string): string {
  let text: string | null = null;
  let where = "";
  if (host.platform === "darwin") {
    const file = plistPath(host.home);
    if (existsSync(file)) {
      text = readFileSync(file, "utf8");
      const loaded = host.exec("launchctl", ["print", `gui/${host.uid}/${SCHEDULE_LABEL}`]).status === 0;
      where = `${file}${loaded ? "" : " (written but not loaded: run `watchtower schedule` again)"}`;
    }
  } else if (host.platform === "linux") {
    const line = readCrontab(host).split("\n").find((l) => l.endsWith(CRON_TAG));
    if (line !== undefined) { text = line; where = "your crontab"; }
  } else {
    throw unsupported(host);
  }
  if (text === null) return "watchtower: no scheduled sync (set one up with `watchtower schedule`)";
  const s = readSchedule(text);
  const lines = [`watchtower: scheduled sync ${s === null ? "(schedule unreadable)" : describe(s)}`, `  job: ${where}`];
  const jobLog = /<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1] ?? />> '([^']+)'/.exec(text)?.[1] ?? log;
  lines.push(`  log: ${jobLog}`);
  if (existsSync(jobLog)) {
    const last = readFileSync(jobLog, "utf8").split("\n").filter((l) => /^\d{4}-\d{2}-\d{2} .*scheduled sync/.test(l)).slice(-1)[0];
    if (last !== undefined) lines.push(`  last: ${last}`);
  }
  return lines.join("\n");
}

function stamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${localDay(d)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * One scheduled run: sync, or, on or after `until`, remove the job. `sync`
 * runs `watchtower sync` and returns its exit code. Lines go to the job's log.
 */
export function runScheduled(opts: {
  until: string | null;
  today: string;
  host: Host;
  sync: () => number;
  print: (line: string) => void;
}): number {
  if (expired(opts.today, opts.until)) {
    opts.print(`${stamp()} scheduled sync: ${opts.today} is on or after --until ${opts.until}; removing the job`);
    opts.print(removeSchedule(opts.host));
    return 0;
  }
  opts.print(`${stamp()} scheduled sync: start`);
  const code = opts.sync();
  opts.print(`${stamp()} scheduled sync: done (exit ${code})`);
  return code;
}
