// A real Postgres (PGlite, in memory) behind the wire format of Neon's HTTP endpoint,
// so tests run the same driver, the same SQL and the same type conversions as production.
const http = require('node:http');
const { PGlite } = require('@electric-sql/pglite');
const { neonConfig } = require('@neondatabase/serverless');

// Neon sends every value as text and lets the driver parse it
const TYPES = [16, 17, 18, 19, 20, 21, 23, 25, 114, 700, 701, 1042, 1043, 1082, 1114, 1184, 1700, 2205, 2950, 3802];
const parsers = Object.fromEntries(TYPES.map((oid) => [oid, (text) => text]));
const serializers = Object.fromEntries(TYPES.map((oid) => [oid, (value) => String(value)]));

async function startNeon() {
  const db = new PGlite();
  await db.waitReady;
  const run = async (target, { query, params }) => {
    const res = await target.query(query, params, { rowMode: 'array', parsers, serializers });
    return { fields: res.fields, rows: res.rows, rowCount: res.affectedRows ?? res.rows.length, command: '' };
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const answer = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (server.down) return answer(500, { message: 'database is down' });
    try {
      const data = JSON.parse(body);
      if (!data.queries) return answer(200, await run(db, data));
      const results = await db.transaction(async (tx) => {
        const list = [];
        for (const query of data.queries) list.push(await run(tx, query));
        return list;
      });
      answer(200, { results });
    } catch (err) {
      answer(400, { message: err.message, code: err.code, detail: err.detail, constraint: err.constraint });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  neonConfig.fetchEndpoint = () => `http://127.0.0.1:${server.address().port}/sql`;
  neonConfig.disableWarningInBrowsers = true;
  process.env.DATABASE_URL = 'postgres://test:test@db.test.local/kirti';
  return {
    db,
    // true makes every query fail, as when Neon is unreachable
    setDown: (down) => { server.down = down; },
    stop: async () => { server.close(); await db.close(); },
  };
}

module.exports = { startNeon };
