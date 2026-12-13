import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';

const rejections422 = new Counter('http_422_insufficient_funds');
const txRejections422 = new Counter('tx_422_insufficient_funds');
const holdRejections422 = new Counter('hold_422_insufficient_funds');
const txIterations = new Counter('tx_iterations');
const holdIterations = new Counter('hold_iterations');
const unexpectedErrors = new Rate('unexpected_error_rate');
const txUnexpectedErrors = new Rate('tx_unexpected_error_rate');
const holdUnexpectedErrors = new Rate('hold_unexpected_error_rate');
const transferDuration = new Trend('transfer_req_duration', true);
const holdCycleDuration = new Trend('hold_authorize_capture_duration', true);

// Treat 200, 201, and 422 (domain INSUFFICIENT_FUNDS) as expected responses
http.setResponseCallback(http.expectedStatuses(200, 201, 422));

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    instant_transfers: {
      executor: 'constant-vus',
      vus: 100,
      duration: '60s',
      exec: 'transferScenario',
    },
    authorize_then_capture: {
      executor: 'constant-vus',
      vus: 100,
      duration: '60s',
      startTime: '62s',
      exec: 'holdCaptureScenario',
    },
  },
};

function randomPair() {
  const from = 2 + Math.floor(Math.random() * 10);
  let to = 2 + Math.floor(Math.random() * 10);
  while (to === from) {
    to = 2 + Math.floor(Math.random() * 10);
  }
  return { from, to };
}

export function setup() {
  // Ensure accounts 2..11 exist and are funded from Bank (account 1)
  const existing = http.get(`${BASE_URL}/accounts`).json();
  const count = Array.isArray(existing) ? existing.length : 0;
  for (let i = count; i <= 10; i++) {
    const createRes = http.post(
      `${BASE_URL}/accounts`,
      JSON.stringify({ ownerName: `Bench-${i}` }),
      { headers: { 'Content-Type': 'application/json' } },
    );
    const acc = createRes.json();
    if (acc && acc.id) {
      http.post(
        `${BASE_URL}/transfers`,
        JSON.stringify({ from: 1, to: acc.id, amount: 1_000_000 }),
        {
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `bench-seed-${acc.id}-${Date.now()}`,
          },
        },
      );
    }
  }
}

export function transferScenario() {
  const { from, to } = randomPair();
  const key = `k6-tx-${__VU}-${__ITER}-${Date.now()}`;
  const res = http.post(
    `${BASE_URL}/transfers`,
    JSON.stringify({ from, to, amount: 100 }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      tags: { scenario: 'instant_transfers' },
    },
  );

  txIterations.add(1);
  transferDuration.add(res.timings.duration);
  if (res.status === 422) {
    rejections422.add(1);
    txRejections422.add(1);
  }
  const ok = check(res, {
    'transfer status 200/201/422': (r) => r.status === 200 || r.status === 201 || r.status === 422,
  });
  unexpectedErrors.add(!ok);
  txUnexpectedErrors.add(!ok);
}

export function holdCaptureScenario() {
  const { from, to } = randomPair();
  const key = `k6-hold-${__VU}-${__ITER}-${Date.now()}`;
  const t0 = Date.now();

  const authRes = http.post(
    `${BASE_URL}/holds`,
    JSON.stringify({ from, to, amount: 100, ttlSeconds: 120 }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      tags: { scenario: 'authorize_then_capture' },
    },
  );

  if (authRes.status === 422) {
    rejections422.add(1);
    holdRejections422.add(1);
  }
  if (authRes.status === 201 || authRes.status === 200) {
    const holdId = authRes.json('holdId');
    const capRes = http.post(`${BASE_URL}/holds/${holdId}/capture`, null, {
      tags: { scenario: 'authorize_then_capture', name: 'POST /holds/:id/capture' },
    });
    holdIterations.add(1);
    holdCycleDuration.add(Date.now() - t0);
    const ok = check(capRes, {
      'capture status 200': (r) => r.status === 200,
    });
    unexpectedErrors.add(!ok);
    holdUnexpectedErrors.add(!ok);
    return;
  }

  holdIterations.add(1);
  holdCycleDuration.add(Date.now() - t0);
  const ok = check(authRes, {
    'authorize status 422': (r) => r.status === 422,
  });
  unexpectedErrors.add(!ok);
  holdUnexpectedErrors.add(!ok);
}

export function handleSummary(data) {
  const reqs = data.metrics.http_reqs?.values || {};
  const dur = data.metrics.http_req_duration?.values || {};
  const errRate = data.metrics.unexpected_error_rate?.values?.rate ?? 0;
  const txErrRate = data.metrics.tx_unexpected_error_rate?.values?.rate ?? 0;
  const holdErrRate = data.metrics.hold_unexpected_error_rate?.values?.rate ?? 0;
  const count422 = data.metrics.http_422_insufficient_funds?.values?.count ?? 0;
  const tx422 = data.metrics.tx_422_insufficient_funds?.values?.count ?? 0;
  const hold422 = data.metrics.hold_422_insufficient_funds?.values?.count ?? 0;
  const txDur = data.metrics.transfer_req_duration?.values || {};
  const holdDur = data.metrics.hold_authorize_capture_duration?.values || {};

  const txCount = data.metrics.tx_iterations?.values?.count ?? 0;
  const holdCount = data.metrics.hold_iterations?.values?.count ?? 0;

  const summary = [
    '',
    '=== wallet-ledger k6 benchmark summary ===',
    `Total HTTP requests : ${reqs.count ?? 0}`,
    `Overall throughput  : ${(reqs.rate ?? 0).toFixed(2)} req/s`,
    `Overall p95 / p99   : ${(dur['p(95)'] ?? 0).toFixed(2)} ms / ${(dur['p(99)'] ?? 0).toFixed(2)} ms`,
    `Overall err / 422   : ${(errRate * 100).toFixed(3)}% / ${count422}`,
    `Transfers (60s)     : count=${txCount}, throughput=${(txCount / 60).toFixed(2)} tx/s, p95=${(txDur['p(95)'] ?? 0).toFixed(2)} ms, p99=${(txDur['p(99)'] ?? 0).toFixed(2)} ms, err=${(txErrRate * 100).toFixed(3)}%, 422=${tx422}`,
    `Auth+Cap (60s)      : count=${holdCount}, throughput=${(holdCount / 60).toFixed(2)} cycles/s, p95=${(holdDur['p(95)'] ?? 0).toFixed(2)} ms, p99=${(holdDur['p(99)'] ?? 0).toFixed(2)} ms, err=${(holdErrRate * 100).toFixed(3)}%, 422=${hold422}`,
    '',
  ].join('\n');

  return { stdout: summary };
}
