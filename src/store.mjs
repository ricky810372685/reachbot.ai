import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  readdirSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const APP_ID = 0x52424149; // RBAI
const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const unsafe = () => {
  throw new Error('UNSAFE_STORAGE');
};
function databaseFile(dir) {
  const path = resolve(dir);
  if (path === repo || path.startsWith(repo + sep)) unsafe();
  mkdirSync(path, { mode: 0o700, recursive: true });
  const info = lstatSync(path);
  const actual = realpathSync(path);
  if (
    !info.isDirectory() ||
    actual === repo ||
    actual.startsWith(repo + sep) ||
    (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077))
  )
    unsafe();
  const file = join(actual, 'reachbot-ai.sqlite');
  const contents = readdirSync(actual);
  if (contents.length && !contents.includes('reachbot-ai.sqlite')) unsafe();
  try {
    const fd = openSync(file, 'wx', 0o600);
    closeSync(fd);
    return { file, fresh: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  // Check the SQLite application ID before opening an existing file for writing.
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))
  )
    unsafe();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const header = Buffer.alloc(100);
    if (
      fstatSync(fd).ino !== stat.ino ||
      readSync(fd, header, 0, 100, 0) !== 100 ||
      header.toString('ascii', 0, 15) !== 'SQLite format 3' ||
      header.readUInt32BE(68) !== APP_ID ||
      ![1, 2].includes(header.readUInt32BE(60))
    )
      unsafe();
  } finally {
    closeSync(fd);
  }
  return { file, fresh: false };
}

const decode = (row) => row && JSON.parse(row.body);
export class Store {
  constructor(dir = process.env.REACHBOT_DATA_DIR || join(homedir(), '.reachbot-ai')) {
    const { file, fresh } = databaseFile(dir);
    const db = (this.db = new DatabaseSync(file));
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA busy_timeout=500; BEGIN EXCLUSIVE');
      if (fresh) {
        db.exec(
          'PRAGMA application_id=' +
            APP_ID +
            '; PRAGMA user_version=1;' +
            'CREATE TABLE config (workspace TEXT PRIMARY KEY, engine TEXT NOT NULL);' +
            'CREATE TABLE products (id TEXT PRIMARY KEY, body TEXT NOT NULL);' +
            'CREATE TABLE jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL);',
        );
        db.prepare('INSERT INTO config VALUES (?,?)').run(randomUUID(), 'codex');
      }
      this.workspace = db.prepare('SELECT workspace FROM config').get().workspace;
      if (db.prepare('PRAGMA user_version').get().user_version === 1) {
        // Migrate in the same exclusive transaction used for app identity and recovery.
        db.exec(`
          CREATE TABLE mail_items (
            id TEXT PRIMARY KEY, mode TEXT NOT NULL, campaign TEXT NOT NULL,
            address TEXT NOT NULL, outlet TEXT NOT NULL, parent TEXT,
            status TEXT NOT NULL, body TEXT NOT NULL
          );
          CREATE UNIQUE INDEX first_recipient ON mail_items(mode,campaign,address)
            WHERE parent IS NULL AND status IN ('queued','sending','sent','unknown');
          CREATE UNIQUE INDEX first_outlet ON mail_items(mode,campaign,outlet)
            WHERE parent IS NULL AND status IN ('queued','sending','sent','unknown');
          CREATE UNIQUE INDEX one_followup ON mail_items(mode,parent)
            WHERE parent IS NOT NULL AND status IN ('queued','sending','sent','unknown');
          CREATE TABLE mail_blocked(mode TEXT NOT NULL, address TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(mode,address));
          CREATE TABLE mail_preferences(mode TEXT PRIMARY KEY, daily_limit INTEGER NOT NULL, polling INTEGER NOT NULL);
          CREATE TABLE simulation_messages(id TEXT PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL);
          CREATE INDEX simulated_thread ON simulation_messages(thread);
          PRAGMA user_version=2;
        `);
      }
      for (const row of db
        .prepare("SELECT body FROM jobs WHERE json_extract(body,'$.status') IN ('queued','running')")
        .all()) {
        this.saveJob({
          ...decode(row),
          status: 'unknown',
          error: '上次运行中断，结果待核实。没有自动重试。',
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.close();
      throw err;
    }
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const answer = work();
      this.db.exec('COMMIT');
      return answer;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  get engine() {
    return this.db.prepare('SELECT engine FROM config').get().engine;
  }
  set engine(id) {
    this.db.prepare('UPDATE config SET engine=?').run(id);
  }
  products() {
    return this.db.prepare('SELECT body FROM products ORDER BY rowid DESC').all().map(decode);
  }
  product(id) {
    return decode(this.db.prepare('SELECT body FROM products WHERE id=?').get(id));
  }
  saveProduct(p) {
    this.db
      .prepare('INSERT INTO products VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(p.id, JSON.stringify(p));
  }
  jobs() {
    return this.db.prepare('SELECT body FROM jobs ORDER BY rowid DESC LIMIT 100').all().map(decode);
  }
  job(id) {
    return decode(this.db.prepare('SELECT body FROM jobs WHERE id=?').get(id));
  }
  saveJob(j) {
    this.db
      .prepare('INSERT INTO jobs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(j.id, JSON.stringify(j));
  }
  close() {
    this.db.close();
  }
}
