import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Server probe: read-only metrics for the server manager panel.
export function createProbe({ root, getRequestCount }) {
const ROOT = root;
// ---- server probe: read-only metrics for the server manager panel ----
let _cpuPrev = null, _netPrev = null, _cgCpuPrev = null;
function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
  return { idle, total };
}
function readNum(p) { try { const v = fs.readFileSync(p, 'utf8').trim(); return v === 'max' ? null : Number(v); } catch { return null; } }
function cgroup() {
  const memMax = readNum('/sys/fs/cgroup/memory.max');
  const memCur = readNum('/sys/fs/cgroup/memory.current');
  let cpuCores = null, cpuUsageUsec = null;
  try {
    const parts = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
    if (parts[0] !== 'max' && Number(parts[1]) > 0) cpuCores = Number(parts[0]) / Number(parts[1]);
  } catch {}
  try {
    const m = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8').match(/usage_usec\s+(\d+)/);
    if (m) cpuUsageUsec = Number(m[1]);
  } catch {}
  return { memMax, memCur, cpuCores, cpuUsageUsec };
}
function netBytes() {
  try {
    let rx = 0, tx = 0;
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const m = line.trim().match(/^(\S+):\s*(.*)$/);
      if (!m || m[1] === 'lo') continue;
      const f = m[2].split(/\s+/).map(Number);
      rx += f[0] || 0; tx += f[8] || 0;
    }
    return { rx, tx };
  } catch { return null; }
}
function dirBytes(dir, depth = 0) {
  if (depth > 6) return 0;
  let sum = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      try { sum += e.isDirectory() ? dirBytes(fp, depth + 1) : fs.statSync(fp).size; } catch {}
      if (sum > 64 * 1024 * 1024 * 1024) break;
    }
  } catch {}
  return sum;
}
async function probeMetrics() {
  const now = Date.now();
  const cg = cgroup();
  let cpuPercent = null, cpuScope = 'host';
  if (cg.cpuUsageUsec !== null && cg.cpuCores) {
    cpuScope = 'cgroup';
    if (_cgCpuPrev && now > _cgCpuPrev.at) {
      cpuPercent = Math.round(((cg.cpuUsageUsec - _cgCpuPrev.usage) / ((now - _cgCpuPrev.at) * 1000 * cg.cpuCores)) * 1000) / 10;
      _cgCpuPrev = { usage: cg.cpuUsageUsec, at: now };
    } else {
      await new Promise(r => setTimeout(r, 250));
      const cg2 = cgroup();
      if (cg2.cpuUsageUsec !== null) cpuPercent = Math.round(((cg2.cpuUsageUsec - cg.cpuUsageUsec) / (250000 * cg.cpuCores)) * 1000) / 10;
      _cgCpuPrev = { usage: cg2.cpuUsageUsec ?? cg.cpuUsageUsec, at: Date.now() };
    }
  } else {
    const cur = cpuTimes();
    if (_cpuPrev && cur.total > _cpuPrev.total) {
      cpuPercent = Math.round((1 - (cur.idle - _cpuPrev.idle) / (cur.total - _cpuPrev.total)) * 1000) / 10;
      _cpuPrev = cur;
    } else {
      await new Promise(r => setTimeout(r, 250));
      const c2 = cpuTimes();
      if (c2.total > cur.total) cpuPercent = Math.round((1 - (c2.idle - cur.idle) / (c2.total - cur.total)) * 1000) / 10;
      _cpuPrev = c2;
    }
  }
  if (cpuPercent !== null) cpuPercent = Math.max(0, Math.min(999, cpuPercent));
  let memory;
  if (cg.memMax && cg.memCur !== null) {
    memory = { totalBytes: cg.memMax, usedBytes: cg.memCur, freeBytes: Math.max(0, cg.memMax - cg.memCur), processRssBytes: process.memoryUsage().rss, scope: 'cgroup' };
  } else {
    const memTotal = os.totalmem();
    let memAvail = os.freemem();
    try { const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s*(\d+) kB/); if (m) memAvail = Number(m[1]) * 1024; } catch {}
    memory = { totalBytes: memTotal, usedBytes: memTotal - memAvail, freeBytes: memAvail, processRssBytes: process.memoryUsage().rss, scope: 'host' };
  }
  let disk = null;
  try {
    const s = fs.statfsSync(ROOT);
    disk = { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize, usedBytes: (s.blocks - s.bfree) * s.bsize, dirUsedBytes: dirBytes(ROOT) };
  } catch { disk = { dirUsedBytes: dirBytes(ROOT) }; }
  const net = netBytes();
  let netRate = null;
  if (net && _netPrev && now > _netPrev.at) {
    const dt = (now - _netPrev.at) / 1000;
    netRate = { rxBytesPerSec: Math.max(0, Math.round((net.rx - _netPrev.rx) / dt)), txBytesPerSec: Math.max(0, Math.round((net.tx - _netPrev.tx) / dt)) };
  }
  if (net) _netPrev = { ...net, at: now };
  return {
    ok: true, probe: 'muse-server-probe/2', at: new Date(now).toISOString(),
    os: { platform: os.platform(), arch: os.arch(), release: os.release() },
    cpu: { percent: cpuPercent, cores: cg.cpuCores || os.cpus().length, hostCores: os.cpus().length, loadavg: os.loadavg().map(x => Math.round(x * 100) / 100), scope: cpuScope, usageSecTotal: cg.cpuUsageUsec !== null ? Math.round(cg.cpuUsageUsec / 1e5) / 10 : null, processCpuSec: Math.round((process.cpuUsage().user + process.cpuUsage().system) / 1e5) / 10 },
    memory,
    disk,
    network: net ? { rxBytes: net.rx, txBytes: net.tx, ...(netRate || {}) } : null,
    uptimeSec: Math.round(os.uptime()), processUptimeSec: Math.round(process.uptime()), requests: getRequestCount(),
  };
}

return { probeMetrics };
}
