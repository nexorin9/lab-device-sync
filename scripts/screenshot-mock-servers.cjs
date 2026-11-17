#!/usr/bin/env node
/**
 * scripts/screenshot-mock-servers.cjs
 * 三个本地 HTTP mock server —— 给 T30 真实运行截图使用：
 *   - 19001: 区域 CDR FHIR R4 POST (Patient/Observation/DiagnosticReport) → 201
 *   - 19002: 区域 MPI FHIR R4 search (Patient?identifier=...) → 1 candidate Bundle
 *   - 19003: OpenAI-compatible chat/completions → 合法 JSON（LOINC + ICD-10 + display_cn）
 *
 * 监听 127.0.0.1 三个端口；start/stop 由 run-screenshot-mock-servers.sh 控制。
 */
const http = require('node:http');

function startMockServer(port, name, handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c.toString('utf-8')));
      req.on('end', () => {
        try {
          handler(req, res, body);
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(e) }));
        }
      });
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`[mock:${name}] listening on http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}

function jsonResponse(res, status, payload, contentType = 'application/json') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

// ─── 区域 CDR FHIR ────────────────────────────────────────────
function cdrHandler(req, res, body) {
  if (req.method !== 'POST') return jsonResponse(res, 404, { error: 'not_found' });
  let parsed = {};
  try { parsed = JSON.parse(body); } catch {}
  const url = req.url || '';
  if (url === '/fhir/Patient') {
    const id = `pat-${Date.now()}`;
    return jsonResponse(res, 201, { resourceType: 'Patient', id, meta: { versionId: '1' } }, 'application/fhir+json');
  }
  if (url === '/fhir/Observation') {
    return jsonResponse(res, 201, { resourceType: 'Observation', id: `obs-${Date.now()}`, meta: { versionId: '1' }, status: 'final' }, 'application/fhir+json');
  }
  if (url === '/fhir/DiagnosticReport') {
    const drId = `dr-${Date.now()}`;
    return jsonResponse(res, 201, { resourceType: 'DiagnosticReport', id: drId, meta: { versionId: '1' }, status: 'final' }, 'application/fhir+json');
  }
  return jsonResponse(res, 404, { error: 'not_found', message: `${req.method} ${url}` }, 'application/fhir+json');
}

// ─── 区域 MPI search ──────────────────────────────────────────
function mpiHandler(req, res, body) {
  if (req.method !== 'GET') return jsonResponse(res, 404, { error: 'not_found' });
  if ((req.url || '').startsWith('/fhir/Patient')) {
    return jsonResponse(res, 200, {
      resourceType: 'Bundle',
      type: 'searchset',
      total: 1,
      entry: [
        {
          fullUrl: 'http://127.0.0.1:19002/fhir/Patient/pat-region-001',
          resource: {
            resourceType: 'Patient',
            id: 'pat-region-001',
            identifier: [{ system: 'urn:oid:2.16.156.205', value: 'MRN20261108001' }],
            name: [{ family: '张', given: ['三'] }],
            birthDate: '1985-03-15',
          },
        },
      ],
    }, 'application/fhir+json');
  }
  return jsonResponse(res, 404, { error: 'not_found' }, 'application/fhir+json');
}

// ─── OpenAI-compatible ────────────────────────────────────────
function llmHandler(req, res, body) {
  if (req.method !== 'POST') return jsonResponse(res, 404, { error: 'not_found' });
  if ((req.url || '').includes('/chat/completions')) {
    // 解析 prompt 中 OBX 自由文本片段
    let parsed = {};
    try { parsed = JSON.parse(body); } catch {}
    const messages = parsed.messages || [];
    const lastUser = messages.filter((m) => m.role === 'user').pop();
    const obxText = lastUser?.content || '';
    let loinc = '6690-2';
    let displayCn = '白细胞计数';
    if (/红细胞/.test(obxText)) { loinc = '789-8'; displayCn = '红细胞计数'; }
    else if (/血小板/.test(obxText)) { loinc = '777-3'; displayCn = '血小板计数'; }
    else if (/尿/.test(obxText)) { loinc = '5804-0'; displayCn = '尿蛋白'; }

    return jsonResponse(res, 200, {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'gpt-4o-mini-mock',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: JSON.stringify({ loinc_code: loinc, icd10_code: null, display_cn: displayCn }),
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
    });
  }
  return jsonResponse(res, 404, { error: 'not_found' });
}

(async () => {
  const servers = await Promise.all([
    startMockServer(19001, 'cdr', cdrHandler),
    startMockServer(19002, 'mpi', mpiHandler),
    startMockServer(19003, 'llm', llmHandler),
  ]);
  process.on('SIGINT', () => servers.forEach((s) => s.close(() => process.exit(0))));
  process.on('SIGTERM', () => servers.forEach((s) => s.close(() => process.exit(0))));
})();