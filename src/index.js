export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      return await handleAPI(request, env, pathname);
    } catch (err) {
      console.error(err);
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};

async function handleAPI(request, env, pathname) {
  const method = request.method;

  if (pathname === '/api/sessions' && method === 'GET') {
    return getSessions(env);
  }
  if (pathname === '/api/sessions' && method === 'POST') {
    return createSession(request, env);
  }
  const deleteMatch = pathname.match(/^\/api\/sessions\/(\d+)$/);
  if (deleteMatch && method === 'DELETE') {
    return deleteSession(env, parseInt(deleteMatch[1], 10));
  }
  if (pathname === '/api/export.csv' && method === 'GET') {
    return exportCSV(env);
  }
  if (pathname === '/api/export.json' && method === 'GET') {
    return exportJSON(env);
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

async function getSessions(env) {
  const [sessionsResult, setsResult] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM sessions ORDER BY date DESC, id DESC'),
    env.DB.prepare('SELECT * FROM sets ORDER BY session_id, exercise, set_index')
  ]);

  const setsMap = {};
  for (const set of setsResult.results) {
    if (!setsMap[set.session_id]) setsMap[set.session_id] = [];
    setsMap[set.session_id].push({
      exercise: set.exercise,
      set_index: set.set_index,
      weight: set.weight,
      reps: set.reps
    });
  }

  const result = sessionsResult.results.map(s => ({
    ...s,
    sets: setsMap[s.id] || []
  }));

  return Response.json(result);
}

async function createSession(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { date, day_type, readiness, notes, entries } = body;

  if (!date || !day_type) {
    return Response.json({ error: 'date and day_type are required' }, { status: 400 });
  }

  const sessionResult = await env.DB.prepare(
    'INSERT INTO sessions (date, day_type, readiness, notes) VALUES (?, ?, ?, ?)'
  ).bind(date, day_type, readiness ?? null, notes ?? null).run();

  const sessionId = sessionResult.meta.last_row_id;

  if (Array.isArray(entries) && entries.length > 0) {
    const stmts = [];
    for (const entry of entries) {
      const { exercise, sets } = entry;
      if (!exercise || !Array.isArray(sets)) continue;
      let setIndex = 1;
      for (const set of sets) {
        const weight = set.weight === '' || set.weight == null ? null : parseFloat(set.weight);
        const reps = set.reps === '' || set.reps == null ? null : parseInt(set.reps, 10);
        if (weight == null && reps == null) continue;
        stmts.push(
          env.DB.prepare(
            'INSERT INTO sets (session_id, exercise, set_index, weight, reps) VALUES (?, ?, ?, ?, ?)'
          ).bind(sessionId, exercise, setIndex++, weight, reps)
        );
      }
    }
    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }
  }

  return Response.json({ id: sessionId }, { status: 201 });
}

async function deleteSession(env, id) {
  // Explicitly delete sets before session (D1 may not enforce FK cascades)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sets WHERE session_id = ?').bind(id),
    env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id)
  ]);
  return Response.json({ ok: true });
}

async function exportCSV(env) {
  const result = await env.DB.prepare(`
    SELECT s.date, s.day_type, se.exercise, se.set_index, se.weight, se.reps
    FROM sets se
    JOIN sessions s ON s.id = se.session_id
    ORDER BY s.date, s.id, se.exercise, se.set_index
  `).all();

  const escape = v => {
    const str = v == null ? '' : String(v);
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  };

  const lines = ['date,day,exercise,set,weight,reps'];
  for (const r of result.results) {
    lines.push([r.date, r.day_type, r.exercise, r.set_index, r.weight, r.reps].map(escape).join(','));
  }

  const today = new Date().toISOString().slice(0, 10);
  return new Response(lines.join('\r\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="liftlog-${today}.csv"`
    }
  });
}

async function exportJSON(env) {
  const result = await env.DB.prepare(`
    SELECT s.date, s.day_type, s.notes, se.exercise, se.set_index, se.weight, se.reps
    FROM sets se
    JOIN sessions s ON s.id = se.session_id
    ORDER BY s.date, s.id, se.exercise, se.set_index
  `).all();

  const today = new Date().toISOString().slice(0, 10);
  return new Response(JSON.stringify(result.results, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="liftlog-${today}.json"`
    }
  });
}
