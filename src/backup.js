// Full database backup as a SQL file that loads straight back into D1:
//   npx wrangler d1 execute <database> --remote --file <backup>.sql
// Tables are recreated if missing (CREATE TABLE IF NOT EXISTS) and every row is written with
// INSERT OR REPLACE, so the file restores into an empty database or on top of the same schema.
// Short-lived security data (sessions, login attempts, reset links, rate counters) is left out:
// after a restore everyone simply signs in again with their existing password.
// Tables are written in creation order so parent rows (users, plans) load before rows that reference them.

const SKIP = new Set(['sessions', 'login_attempts', 'password_resets', 'rate_events', 'sqlite_sequence', 'd1_migrations']);
const skipTable = (name) => SKIP.has(name) || name.startsWith('_cf_') || name.startsWith('sqlite_');
const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';

function literal(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return Number.isFinite(Number(v)) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
    const bytes = new Uint8Array(v.buffer ? v.buffer : v);
    return "X'" + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('') + "'";
  }
  return "'" + String(v).replace(/'/g, "''") + "'";
}

// D1 refuses SQL statements over 100 KB, so a long value (a photo, a contract, a big section) is written as
// a short INSERT followed by UPDATEs that append the rest. Non-ASCII text can take 3 bytes a character.
function pieces(v) {
  if (typeof v !== 'string') return [v];
  const max = /^[\x00-\x7f]*$/.test(v) ? 80_000 : 25_000, out = [];
  for (let i = 0; i < v.length;) {
    let end = Math.min(v.length, i + max);
    if (end < v.length && /[\ud800-\udbff]/.test(v[end - 1])) end--; // never split an emoji in half
    out.push(v.slice(i, end)); i = end;
  }
  return out.length ? out : [''];
}
function* rowSql(table, row, pk) {
  const cols = Object.keys(row), cut = cols.map((c) => pk.length && !pk.includes(c) ? pieces(row[c]) : [row[c]]);
  yield `INSERT OR REPLACE INTO ${ident(table)} (${cols.map(ident).join(', ')}) VALUES (${cut.map((x) => literal(x[0])).join(', ')});\n`;
  const where = pk.map((c) => `${ident(c)} = ${literal(row[c])}`).join(' AND ');
  for (let i = 0; i < cols.length; i++) for (const more of cut[i].slice(1)) {
    yield `UPDATE ${ident(table)} SET ${ident(cols[i])} = ${ident(cols[i])} || ${literal(more)} WHERE ${where};\n`;
  }
}
// Files are read a few MB at a time, so a plan full of documents never has to fit in the Worker's memory.
async function* readRows(db, table) {
  if (table !== 'plan_files') { yield* (await db.prepare(`SELECT * FROM ${ident(table)}`).all()).results; return; }
  const { results: list } = await db.prepare('SELECT rowid AS id, LENGTH(data) AS len FROM plan_files ORDER BY rowid').all();
  for (let i = 0; i < list.length;) {
    let j = i, sum = 0;
    while (j < list.length && (j === i || sum + list[j].len <= 4_000_000)) sum += list[j++].len;
    yield* (await db.prepare('SELECT * FROM plan_files WHERE rowid BETWEEN ? AND ? ORDER BY rowid').bind(list[i].id, list[j - 1].id).all()).results;
    i = j;
  }
}

export async function* sqlBackup(db, { appName = 'nadu-wedding', env = 'production' } = {}) {
  const { results: objects } = await db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table', 'index') ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid"
  ).all();
  const tables = objects.filter((o) => o.type === 'table' && !skipTable(o.name));
  const indexes = objects.filter((o) => o.type === 'index' && !skipTable(o.tbl_name) && !o.name.startsWith('sqlite_'));
  yield [
    `-- ${appName} full backup (${env}) taken ${new Date().toISOString()}`,
    '-- Restore: npx wrangler d1 execute <database-name> --remote --file <this-file>.sql',
    '-- Excludes sign-in sessions and other short-lived security data; passwords are kept as hashes.',
    'PRAGMA defer_foreign_keys = true;', '', ''
  ].join('\n');
  for (const t of tables) yield t.sql.replace(/^CREATE TABLE\s+(?!IF NOT EXISTS)/i, 'CREATE TABLE IF NOT EXISTS ') + ';\n';
  for (const i of indexes) yield i.sql.replace(/^CREATE (UNIQUE )?INDEX\s+(?!IF NOT EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS ') + ';\n';
  yield '\n';
  const counts = {};
  for (const t of tables) {
    const { results: info } = await db.prepare(`PRAGMA table_info(${ident(t.name)})`).all();
    const pk = info.filter((c) => c.pk).map((c) => c.name);
    counts[t.name] = 0;
    for await (const r of readRows(db, t.name)) { counts[t.name]++; yield* rowSql(t.name, r, pk); }
  }
  yield `\n-- rows: ${JSON.stringify(counts)}\n`; // last line: a file without it was cut short
}

export function backupResponse(db, env = 'production') {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
  const name = `nadu-wedding-${env}-backup-${stamp}.sql`;
  const lines = sqlBackup(db, { env }), enc = new TextEncoder();
  const body = new ReadableStream({
    async pull(c) {
      let chunk = '';
      while (chunk.length < 65_536) {
        const { value, done } = await lines.next();
        if (done) { if (chunk) c.enqueue(enc.encode(chunk)); c.close(); return; }
        chunk += value;
      }
      c.enqueue(enc.encode(chunk));
    }
  });
  return new Response(body, {
    headers: {
      'content-type': 'application/sql; charset=utf-8',
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'no-store'
    }
  });
}
