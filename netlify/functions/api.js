/**
 * Прослойка Netlify: принимает запросы приложения и пересылает их в Cloudflare Worker.
 *
 * Зачем: домен *.workers.dev блокируется российскими провайдерами (сброс TLS),
 * поэтому телефон не может достучаться до воркера напрямую. Домен *.netlify.app
 * из РФ открывается, а до Cloudflare запрос доходит уже с серверов Netlify.
 *
 * Маршрут настраивается в netlify.toml: /api/* -> /.netlify/functions/api/:splat
 */

const WORKER = 'https://calc-smen.vladislavskosarev.workers.dev';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json; charset=utf-8'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS, body: '' };
  }

  const path = (event.path || '').replace(/^\/api/, '') || '/';
  const target = WORKER + '/api' + path;

  try {
    let body;
    if (event.httpMethod === 'POST') {
      body = event.body || '';
      if (event.isBase64Encoded) body = Buffer.from(body, 'base64').toString('utf8');
      if (body && body.trim().charAt(0) !== '{') {
  if ((event.path || '').indexOf('/debug') >= 0) {
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        path: event.path,
        len: (event.body || '').length,
        base64: !!event.isBase64Encoded,
        head: String(event.body || '').slice(0, 60),
        contentType: (event.headers && (event.headers['content-type'] || event.headers['Content-Type'])) || null
      })
    };
  }

  try {
          const decoded = Buffer.from(body, 'base64').toString('utf8');
          if (decoded.trim().charAt(0) === '{') body = decoded;
        } catch (e) { /* оставляем как есть */ }
      }
    }

    const res = await fetch(target, {
      method: event.httpMethod,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: body
    });
    const text = await res.text();
    return { statusCode: res.status, headers: CORS, body: text };
  } catch (e) {
    return {
      statusCode: 502,
      headers: CORS,
      body: JSON.stringify({ ok: false, error: 'upstream', detail: String((e && e.message) || e) })
    };
  }
};
