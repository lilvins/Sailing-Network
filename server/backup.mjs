// backup.mjs — a whole, readable copy of the database, made while the server runs.
//
//   node server/backup.mjs
//
// Copying the .db file by hand while the server writes can give a broken copy
// (part of the data sits in the -wal file). This asks SQLite for the copy, checks
// that the copy opens and is sound, then deletes the oldest ones.
//
//   SN_DB_PATH      the database (same setting as the server)
//   SN_BACKUP_DIR   where the copies go. Default: a "backups" folder next to the database
//   SN_BACKUP_KEEP  how many copies to keep. Default: 14
//
// The copies are on the same disk as the database: they save you from a bad
// update or a mistake, not from losing the disk. Copy them off the server too.

import { createClient } from "@libsql/client";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NAME = /^sailing-\d{8}-\d{6}\.db$/;
const two = (n) => String(n).padStart(2, "0");

/** sailing-YYYYMMDD-HHMMSS.db, in UTC: the names sort by time. */
export function backupName(at = new Date()) {
  const day = `${at.getUTCFullYear()}${two(at.getUTCMonth() + 1)}${two(at.getUTCDate())}`;
  const time = `${two(at.getUTCHours())}${two(at.getUTCMinutes())}${two(at.getUTCSeconds())}`;
  return `sailing-${day}-${time}.db`;
}

/**
 * Copy the database at `dbPath` into `dir` and keep the newest `keep` copies.
 * Returns { file, bytes, removed }. Throws, leaving no half copy, when the
 * database is missing or the copy does not pass SQLite's own check.
 */
export async function backup({ dbPath, dir, keep = 14, at = new Date() }) {
  if (!existsSync(dbPath)) throw new Error(`No database at ${dbPath}`);
  if (!Number.isInteger(keep) || keep < 1) throw new Error("SN_BACKUP_KEEP must be a whole number, 1 or more");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, backupName(at));
  if (existsSync(file)) throw new Error(`${file} already exists`);

  // The copy is checked through the same connection (attach, check, detach): a
  // second connection would keep the file locked on Windows after it is closed.
  const source = createClient({ url: pathToFileURL(dbPath).href });
  let verdict;
  try {
    await source.execute({ sql: "VACUUM INTO ?", args: [file] });
    await source.execute({ sql: "ATTACH DATABASE ? AS snapshot", args: [file] });
    try {
      verdict = (await source.execute("PRAGMA snapshot.integrity_check")).rows[0]?.[0];
    } finally {
      await source.execute("DETACH DATABASE snapshot");
    }
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  } finally {
    source.close();
  }
  if (verdict !== "ok") {
    rmSync(file, { force: true });
    throw new Error(`The copy failed SQLite's check: ${verdict}`);
  }

  const copies = readdirSync(dir).filter((f) => NAME.test(f)).sort();
  const removed = copies.slice(0, Math.max(0, copies.length - keep));
  for (const old of removed) rmSync(join(dir, old), { force: true });
  return { file, bytes: statSync(file).size, removed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbPath = resolve(process.env.SN_DB_PATH || join(dirname(fileURLToPath(import.meta.url)), "sailing.db"));
  const dir = resolve(process.env.SN_BACKUP_DIR || join(dirname(dbPath), "backups"));
  const keep = Number(process.env.SN_BACKUP_KEEP || 14);
  try {
    const done = await backup({ dbPath, dir, keep });
    console.log(`Backup: ${done.file} (${(done.bytes / 1024 / 1024).toFixed(1)} MB)`);
    if (done.removed.length) console.log(`Removed ${done.removed.length} old: ${done.removed.join(", ")}`);
  } catch (error) {
    console.error(`Backup failed: ${error.message}`);
    process.exit(1);
  }
}
