// Self-contained ISO/IEC 18004 Byte-mode QR Code encoder (Error Correction Level L, Versions 1..20).
// Zero external dependencies and zero network requests.

const CAPACITY_L = [
  0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271,
  321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
];

// [numBlocksGroup1, dataCodewordsPerBlock1, numBlocksGroup2, dataCodewordsPerBlock2, ecCodewordsPerBlock]
const EC_TABLE_L = [
  null,
  [1, 19, 0, 0, 7],
  [1, 34, 0, 0, 10],
  [1, 55, 0, 0, 15],
  [1, 80, 0, 0, 20],
  [1, 108, 0, 0, 26],
  [2, 68, 0, 0, 18],
  [2, 78, 0, 0, 20],
  [2, 97, 0, 0, 24],
  [2, 116, 0, 0, 30],
  [2, 68, 2, 69, 18],
  [4, 81, 0, 0, 20],
  [2, 92, 2, 93, 24],
  [4, 107, 0, 0, 26],
  [3, 115, 1, 116, 30],
  [5, 87, 1, 88, 22],
  [5, 98, 1, 99, 24],
  [1, 107, 5, 108, 28],
  [5, 120, 1, 121, 30],
  [3, 113, 4, 114, 28],
  [3, 107, 5, 108, 28],
];

const ALIGNMENT_POSITIONS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function selectVersion(byteLength) {
  for (let v = 1; v <= 20; v += 1) {
    if (byteLength <= CAPACITY_L[v]) return v;
  }
  throw new RangeError(`QR payload too large (${byteLength} bytes; max ${CAPACITY_L[20]})`);
}

function buildCodewords(bytes, version) {
  const [g1Blocks, g1Data, g2Blocks, g2Data, ecPerBlock] = EC_TABLE_L[version];
  const totalDataCodewords = g1Blocks * g1Data + g2Blocks * g2Data;
  const bits = [];

  // Byte mode indicator (0100) + character count indicator
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(bits, b, 8);

  const maxBits = totalDataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(bits, 0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j];
    dataBytes.push(val);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataBytes.length < totalDataCodewords) {
    dataBytes.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < g1Blocks; b += 1) {
    const slice = Uint8Array.from(dataBytes.slice(offset, offset + g1Data));
    offset += g1Data;
    blocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecPerBlock));
  }
  for (let b = 0; b < g2Blocks; b += 1) {
    const slice = Uint8Array.from(dataBytes.slice(offset, offset + g2Data));
    offset += g2Data;
    blocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of blocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const ec of ecBlocks) interleaved.push(ec[i]);
  }
  return interleaved;
}

function createMatrix(size) {
  return {
    modules: Array.from({ length: size }, () => new Array(size).fill(false)),
    reserved: Array.from({ length: size }, () => new Array(size).fill(false)),
  };
}

function setModule(matrix, r, c, dark, isReserved = true) {
  matrix.modules[r][c] = dark;
  if (isReserved) matrix.reserved[r][c] = true;
}

function placeFinder(matrix, top, left) {
  const size = matrix.modules.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setModule(matrix, r, c, inOuter && (isBorder || isInner), true);
    }
  }
}

function placeAlignment(matrix, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setModule(matrix, centerR + dr, centerC + dc, dark, true);
    }
  }
}

function populateFunctionPatterns(matrix, version) {
  const size = matrix.modules.length;
  placeFinder(matrix, 0, 0);
  placeFinder(matrix, 0, size - 7);
  placeFinder(matrix, size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    if (!matrix.reserved[6][i]) setModule(matrix, 6, i, dark, true);
    if (!matrix.reserved[i][6]) setModule(matrix, i, 6, dark, true);
  }

  const align = ALIGNMENT_POSITIONS[version];
  const lastAlign = align[align.length - 1];
  for (const r of align) {
    for (const c of align) {
      // Skip only the 3 finder-pattern corners; alignment patterns on row/col 6
      // (e.g. (6, 22) and (22, 6) in Version 7) overlap timing patterns, not finders.
      if (
        (r === align[0] && c === align[0]) ||
        (r === align[0] && c === lastAlign) ||
        (r === lastAlign && c === align[0])
      ) {
        continue;
      }
      placeAlignment(matrix, r, c);
    }
  }

  // Dark module
  setModule(matrix, 4 * version + 9, 8, true, true);

  // Reserve format info areas
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      matrix.reserved[8][i] = true;
      matrix.reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    matrix.reserved[8][size - 1 - i] = true;
    matrix.reserved[size - 1 - i][8] = true;
  }

  // Version info areas (versions >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setModule(matrix, a, b, dark, true);
      setModule(matrix, b, a, dark, true);
    }
  }
}

function placeDataBits(matrix, codewords) {
  const size = matrix.modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let lr = 0; lr < 2; lr += 1) {
        const c = right - lr;
        if (matrix.reserved[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        matrix.modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMaskAndFormat(matrix, mask) {
  const size = matrix.modules.length;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!matrix.reserved[r][c] && maskPredicate(mask, r, c)) {
        matrix.modules[r][c] = !matrix.modules[r][c];
      }
    }
  }

  // EC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const formatBits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i < 15; i += 1) {
    const dark = ((formatBits >>> i) & 1) === 1;
    // Vertical copy
    if (i < 6) matrix.modules[i][8] = dark;
    else if (i < 8) matrix.modules[i + 1][8] = dark;
    else matrix.modules[size - 15 + i][8] = dark;

    // Horizontal copy
    if (i < 8) matrix.modules[8][size - 1 - i] = dark;
    else if (i < 9) matrix.modules[8][15 - i] = dark;
    else matrix.modules[8][14 - i] = dark;
  }
}

function penaltyScore(modules) {
  const n = modules.length;
  let score = 0;

  for (let r = 0; r < n; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += runLen - 2;
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += runLen - 2;
  }

  for (let c = 0; c < n; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += runLen - 2;
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += runLen - 2;
  }

  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const m = modules[r][c];
      if (m === modules[r][c + 1] && m === modules[r + 1][c] && m === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  return score;
}

export function encodeQrMatrix(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new TypeError('QR payload must be a non-empty string');
  }
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const codewords = buildCodewords(bytes, version);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const matrix = createMatrix(size);
    populateFunctionPatterns(matrix, version);
    placeDataBits(matrix, codewords);
    applyMaskAndFormat(matrix, mask);
    const score = penaltyScore(matrix.modules);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = matrix.modules;
    }
  }

  return { version, size, mask: bestMask, modules: bestModules };
}

export function qrMatrixToSvgPath(modules) {
  const parts = [];
  for (let r = 0; r < modules.length; r += 1) {
    for (let c = 0; c < modules[r].length; c += 1) {
      if (modules[r][c]) {
        parts.push(`M${c},${r}h1v1h-1z`);
      }
    }
  }
  return parts.join('');
}
