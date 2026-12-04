import fs from 'node:fs';
import net from 'node:net';

const DEFAULT_SAMPLES_PER_SUBNET = 5n;
const V4_SAMPLE_THRESHOLD_PREFIX = 24;
const V6_SAMPLE_THRESHOLD_PREFIX = 48;

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0n;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8n) | BigInt(n);
  }
  return val;
}

function bigIntToIpv4(val: bigint): string {
  const b0 = Number((val >> 24n) & 0xffn);
  const b1 = Number((val >> 16n) & 0xffn);
  const b2 = Number((val >> 8n) & 0xffn);
  const b3 = Number(val & 0xffn);
  return `${b0}.${b1}.${b2}.${b3}`;
}

function expandIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToBigInt(tok);
        if (v4 === null) return null;
        out.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]);
  const right = parsePart(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv6ToBigInt(ip: string): bigint | null {
  const groups = expandIpv6Groups(ip);
  if (!groups) return null;
  let val = 0n;
  for (const g of groups) {
    val = (val << 16n) | BigInt(g);
  }
  return val;
}

function bigIntToIpv6(val: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((val >> BigInt(i * 16)) & 0xffffn));
  }
  // Compress longest run of zeros per RFC 5952
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${left}::${right}`;
}

interface ParsedCidr {
  isV6: boolean;
  prefix: number;
  start: bigint;
  end: bigint;
}

function parseCidr(s: string): ParsedCidr | null {
  const slashIdx = s.indexOf('/');
  if (slashIdx <= 0) return null;
  const ipPart = s.slice(0, slashIdx).trim();
  const prefixPart = s.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixPart)) return null;
  const prefix = Number(prefixPart);

  const ipVer = net.isIP(ipPart);
  if (ipVer === 4 && prefix >= 0 && prefix <= 32) {
    const val = ipv4ToBigInt(ipPart);
    if (val === null) return null;
    const fullMask = 0xffffffffn;
    const hostBits = BigInt(32 - prefix);
    const mask = hostBits >= 32n ? 0n : (fullMask << hostBits) & fullMask;
    const start = val & mask;
    const end = start | (~mask & fullMask);
    return { isV6: false, prefix, start, end };
  }

  if (ipVer === 6 && prefix >= 0 && prefix <= 128) {
    const val = ipv6ToBigInt(ipPart);
    if (val === null) return null;
    const fullMask = (1n << 128n) - 1n;
    const hostBits = BigInt(128 - prefix);
    const mask = hostBits >= 128n ? 0n : (fullMask << hostBits) & fullMask;
    const start = val & mask;
    const end = start | (~mask & fullMask);
    return { isV6: true, prefix, start, end };
  }

  return null;
}

function calculateSampleCount(prefix: number, isV4: boolean): bigint {
  const threshold = isV4 ? V4_SAMPLE_THRESHOLD_PREFIX : V6_SAMPLE_THRESHOLD_PREFIX;
  const shift = BigInt(Math.max(0, threshold - prefix));
  return (1n << shift) * DEFAULT_SAMPLES_PER_SUBNET;
}

function randomBigIntMod(mod: bigint): bigint {
  if (mod <= 1n) return 0n;
  // Use 64-bit random chunks to avoid bias
  const hi = BigInt(Math.floor(Math.random() * 0x100000000));
  const lo = BigInt(Math.floor(Math.random() * 0x100000000));
  const r = (hi << 32n) | lo;
  return r % mod;
}

type Segment =
  | {
      kind: 'static';
      ips: string[];
      cursor: number;
      exhausted: boolean;
    }
  | {
      kind: 'cidr';
      start: bigint;
      intervalSize: bigint;
      lastSize: bigint;
      totalCount: number;
      current: number;
      isV6: boolean;
      exhausted: boolean;
    };

export class IpPool {
  private segments: Segment[] = [];
  private cursor = 0;
  private activeCount = 0;
  private _totalCount = 0;

  constructor(sources: string[]) {
    const singleIps: string[] = [];
    const cidrSegments: Segment[] = [];
    let total = 0;

    for (const raw of sources) {
      const s = raw.trim();
      if (!s || s.startsWith('#') || s.startsWith('//')) continue;

      let cidrPart = s;
      let customCount: bigint | null = null;
      const eqIdx = s.indexOf('=');
      if (eqIdx > 0) {
        cidrPart = s.slice(0, eqIdx).trim();
        const countStr = s.slice(eqIdx + 1).trim();
        if (/^\d+$/.test(countStr)) {
          const parsed = BigInt(countStr);
          if (parsed > 0n) customCount = parsed;
        }
      }

      const ipVer = net.isIP(cidrPart);
      if (ipVer === 4 || ipVer === 6) {
        singleIps.push(cidrPart);
        total += 1;
        continue;
      }

      const cidr = parseCidr(cidrPart);
      if (!cidr) continue;

      if ((!cidr.isV6 && cidr.prefix === 32) || (cidr.isV6 && cidr.prefix === 128)) {
        singleIps.push(cidr.isV6 ? bigIntToIpv6(cidr.start) : bigIntToIpv4(cidr.start));
        total += 1;
        continue;
      }

      const rangeSize = cidr.end - cidr.start + 1n;
      const desired = customCount ?? calculateSampleCount(cidr.prefix, !cidr.isV6);
      const sampleCountBig = desired < rangeSize ? desired : rangeSize;
      // Cap single CIDR segment JS array/counter safely
      const sampleCount = Number(sampleCountBig > 1_000_000n ? 1_000_000n : sampleCountBig);
      const effectiveSampleBig = BigInt(sampleCount);

      const intervalSize =
        effectiveSampleBig > 0n
          ? rangeSize / effectiveSampleBig > 1n
            ? rangeSize / effectiveSampleBig
            : 1n
          : 1n;

      const lastSize =
        effectiveSampleBig > 0n
          ? cidr.end - (cidr.start + (effectiveSampleBig - 1n) * intervalSize) + 1n
          : intervalSize;

      cidrSegments.push({
        kind: 'cidr',
        start: cidr.start,
        intervalSize,
        lastSize,
        totalCount: sampleCount,
        current: 0,
        isV6: cidr.isV6,
        exhausted: false,
      });
      total += sampleCount;
    }

    if (singleIps.length > 0) {
      this.segments.push({
        kind: 'static',
        ips: singleIps,
        cursor: 0,
        exhausted: false,
      });
    }

    this.segments.push(...cidrSegments);
    this.activeCount = this.segments.length;
    this._totalCount = total;
  }

  static fromFile(filePath: string): IpPool {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      return new IpPool(content.split(/\r?\n/));
    } catch {
      return new IpPool([]);
    }
  }

  totalCount(): number {
    return this._totalCount;
  }

  private nextFromSegment(seg: Segment): string | null {
    if (seg.kind === 'static') {
      if (seg.cursor >= seg.ips.length) return null;
      return seg.ips[seg.cursor++];
    }

    if (seg.current >= seg.totalCount) return null;
    const idx = seg.current++;
    const intervalStart = seg.start + BigInt(idx) * seg.intervalSize;
    const actualSize = idx === seg.totalCount - 1 ? seg.lastSize : seg.intervalSize;
    const offset = randomBigIntMod(actualSize);
    const ipVal = intervalStart + offset;
    return seg.isV6 ? bigIntToIpv6(ipVal) : bigIntToIpv4(ipVal);
  }

  pop(): string | null {
    if (this.segments.length === 0) return null;

    while (true) {
      if (this.activeCount === 0) {
        return null;
      }

      const startIdx = this.cursor++;
      for (let i = 0; i < this.segments.length; i++) {
        const seg = this.segments[(startIdx + i) % this.segments.length];
        const ip = this.nextFromSegment(seg);
        if (ip !== null) return ip;

        if (!seg.exhausted) {
          seg.exhausted = true;
          this.activeCount--;
        }
      }

      for (const seg of this.segments) {
        if (seg.kind === 'static') {
          seg.cursor = 0;
        } else {
          seg.current = 0;
        }
        seg.exhausted = false;
      }
      this.cursor = 0;
      this.activeCount = this.segments.length;
    }
  }
}
