// Pure TypeScript BLAKE3-256 implementation (zero dependencies, erasable TS).
// Used for byte-exact 2.2 MiB mws_spill integrity verification on Workers & Node 24.

const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function g(
  s: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  mx: number,
  my: number,
): void {
  s[a] = (s[a]! + s[b]! + mx) | 0;
  s[d] = rotr32(s[d]! ^ s[a]!, 16);
  s[c] = (s[c]! + s[d]!) | 0;
  s[b] = rotr32(s[b]! ^ s[c]!, 12);
  s[a] = (s[a]! + s[b]! + my) | 0;
  s[d] = rotr32(s[d]! ^ s[a]!, 8);
  s[c] = (s[c]! + s[d]!) | 0;
  s[b] = rotr32(s[b]! ^ s[c]!, 7);
}

function compress(
  cv: Uint32Array,
  blockWords: Uint32Array,
  counter: number,
  blockLen: number,
  flags: number,
  out: Uint32Array,
): void {
  const s = new Uint32Array(16);
  for (let i = 0; i < 8; i++) s[i] = cv[i]!;
  s[8] = IV[0]!;
  s[9] = IV[1]!;
  s[10] = IV[2]!;
  s[11] = IV[3]!;
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 4294967296) >>> 0;
  s[14] = blockLen >>> 0;
  s[15] = flags >>> 0;

  const m = new Uint32Array(blockWords);
  const tmp = new Uint32Array(16);
  for (let r = 0; r < 7; r++) {
    g(s, 0, 4, 8, 12, m[0]!, m[1]!);
    g(s, 1, 5, 9, 13, m[2]!, m[3]!);
    g(s, 2, 6, 10, 14, m[4]!, m[5]!);
    g(s, 3, 7, 11, 15, m[6]!, m[7]!);
    g(s, 0, 5, 10, 15, m[8]!, m[9]!);
    g(s, 1, 6, 11, 12, m[10]!, m[11]!);
    g(s, 2, 7, 8, 13, m[12]!, m[13]!);
    g(s, 3, 4, 9, 14, m[14]!, m[15]!);
    if (r < 6) {
      for (let i = 0; i < 16; i++) tmp[i] = m[MSG_PERM[i]!]!;
      m.set(tmp);
    }
  }
  for (let i = 0; i < 8; i++) {
    out[i] = s[i]! ^ s[i + 8]!;
  }
}

function readBlockWords(bytes: Uint8Array, offset: number, len: number, dst: Uint32Array): void {
  dst.fill(0);
  const full = len >>> 2;
  for (let i = 0; i < full; i++) {
    const p = offset + (i << 2);
    dst[i] =
      (bytes[p]! |
        (bytes[p + 1]! << 8) |
        (bytes[p + 2]! << 16) |
        (bytes[p + 3]! << 24)) >>>
      0;
  }
  const rem = len & 3;
  if (rem > 0) {
    let w = 0;
    const p = offset + (full << 2);
    for (let i = 0; i < rem; i++) {
      w |= bytes[p + i]! << (i << 3);
    }
    dst[full] = w >>> 0;
  }
}

export function blake3Hex(input: Uint8Array): string {
  const cvStack: Uint32Array[] = [];
  const blockWords = new Uint32Array(16);
  const parentWords = new Uint32Array(16);
  const outCv = new Uint32Array(8);

  if (input.byteLength === 0) {
    compress(IV, blockWords, 0, 0, CHUNK_START | CHUNK_END | ROOT, outCv);
    return cvToHex(outCv);
  }

  const totalChunks = Math.ceil(input.byteLength / 1024);
  for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
    const chunkStart = chunkIdx * 1024;
    const chunkEnd = Math.min(chunkStart + 1024, input.byteLength);
    const chunkLen = chunkEnd - chunkStart;
    const cv = new Uint32Array(IV);
    const blocks = Math.max(1, Math.ceil(chunkLen / 64));

    for (let b = 0; b < blocks; b++) {
      const bStart = chunkStart + b * 64;
      const bLen = Math.min(64, chunkEnd - bStart);
      readBlockWords(input, bStart, bLen, blockWords);
      let flags = 0;
      if (b === 0) flags |= CHUNK_START;
      if (b === blocks - 1) flags |= CHUNK_END;
      if (totalChunks === 1 && b === blocks - 1) flags |= ROOT;
      compress(cv, blockWords, chunkIdx, bLen, flags, outCv);
      cv.set(outCv);
    }

    if (totalChunks === 1) {
      return cvToHex(cv);
    }

    let newCv = cv;
    let totalFinished = chunkIdx + 1;
    while ((totalFinished & 1) === 0) {
      const left = cvStack.pop()!;
      for (let i = 0; i < 8; i++) parentWords[i] = left[i]!;
      for (let i = 0; i < 8; i++) parentWords[i + 8] = newCv[i]!;
      const isRoot = chunkIdx === totalChunks - 1 && cvStack.length === 0;
      compress(IV, parentWords, 0, 64, PARENT | (isRoot ? ROOT : 0), outCv);
      newCv = new Uint32Array(outCv);
      totalFinished >>>= 1;
    }
    cvStack.push(newCv);
  }

  let acc = cvStack.pop()!;
  while (cvStack.length > 0) {
    const left = cvStack.pop()!;
    for (let i = 0; i < 8; i++) parentWords[i] = left[i]!;
    for (let i = 0; i < 8; i++) parentWords[i + 8] = acc[i]!;
    const isRoot = cvStack.length === 0;
    compress(IV, parentWords, 0, 64, PARENT | (isRoot ? ROOT : 0), outCv);
    acc = new Uint32Array(outCv);
  }
  return cvToHex(acc);
}

function cvToHex(cv: Uint32Array): string {
  let hex = "";
  for (let i = 0; i < 8; i++) {
    const w = cv[i]!;
    hex += (w & 0xff).toString(16).padStart(2, "0");
    hex += ((w >>> 8) & 0xff).toString(16).padStart(2, "0");
    hex += ((w >>> 16) & 0xff).toString(16).padStart(2, "0");
    hex += ((w >>> 24) & 0xff).toString(16).padStart(2, "0");
  }
  return hex;
}
