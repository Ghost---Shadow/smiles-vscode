/**
 * NMR shift predictor for VS Code extension.
 *
 * Wraps vamos-hose's SMILES-to-HOSE and database lookup pipeline,
 * using Node.js require() for chunk loading (since esbuild bundles to CJS).
 */
import * as path from 'path';
import * as fs from 'fs';
import { smilesToHoseCodes } from 'vamos-hose/src/smiles-to-hose.js';

// ── Chunk loading via require() instead of dynamic import() ──────────

const NUM_CHUNKS = 256;
const chunkCache = new Map();

/**
 * Hash a string to a 32-bit integer (must match vamos-hose's shard_database.mjs).
 */
function hashCode(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function chunkIndex(hoseCode) {
  return hashCode(hoseCode) % NUM_CHUNKS;
}

/**
 * Resolve the chunks directory.
 * After esbuild, chunks live at dist/chunks/ (copied by esbuild.js).
 * During development, they're in node_modules/vamos-hose/chunks/.
 */
function getChunksDir() {
  // Try dist/chunks/ first (bundled extension)
  const distChunks = path.join(__dirname, 'chunks');
  if (fs.existsSync(distChunks)) return distChunks;

  // Fallback: node_modules path (dev)
  const nmChunks = path.join(__dirname, '..', 'node_modules', 'vamos-hose', 'chunks');
  if (fs.existsSync(nmChunks)) return nmChunks;

  return distChunks; // Will fail at load time with a clear error
}

let chunksDir = null;

function loadChunk(idx) {
  if (chunkCache.has(idx)) return chunkCache.get(idx);
  if (!chunksDir) chunksDir = getChunksDir();

  const chunkName = `chunk_${String(idx).padStart(3, '0')}.js`;
  const chunkPath = path.join(chunksDir, chunkName);

  // Read and eval the chunk (it's `export default { ... }`)
  const code = fs.readFileSync(chunkPath, 'utf-8');
  // The chunk files are ESM: "export default { ... }"
  // Extract the object by stripping the export default wrapper
  const match = code.match(/export\s+default\s+/);
  if (!match) throw new Error(`Invalid chunk format: ${chunkName}`);

  const jsonStr = code.slice(match.index + match[0].length);
  // Use Function constructor to eval the object literal safely
  // eslint-disable-next-line no-new-func
  const data = new Function(`return (${jsonStr})`)();
  chunkCache.set(idx, data);
  return data;
}

/**
 * Compute weighted average shift from a DB entry.
 */
function computeWeightedAvg(entry) {
  let totalWeight = 0;
  let weightedSum = 0;
  for (const [key, val] of Object.entries(entry)) {
    if (key === 'n' || key === 's') continue;
    weightedSum += val.avg * val.cnt;
    totalWeight += val.cnt;
  }
  if (totalWeight === 0) return 0;
  return Math.round((weightedSum / totalWeight) * 10) / 10;
}

/**
 * Look up a single HOSE code in the sharded DB.
 */
function queryHose(hoseCode) {
  const idx = chunkIndex(hoseCode);
  const chunk = loadChunk(idx);
  const entry = chunk[hoseCode];
  if (!entry) return null;
  return {
    avgShift: computeWeightedAvg(entry),
    nucleus: entry.n,
  };
}

/**
 * Predict 13C NMR shifts for a SMILES string.
 *
 * @param {string} smiles - SMILES string
 * @returns {{ shifts: Array<{shift: number, atom: string, hose: string}>, error: string|null }}
 */
export function predictNmrShifts(smiles) {
  try {
    const hoseCodes = smilesToHoseCodes(smiles);
    if (!hoseCodes || hoseCodes.length === 0) {
      return { shifts: [], error: 'No HOSE codes generated' };
    }

    const shifts = [];
    for (const { atom, atomIndex, hoseCodes: codes } of hoseCodes) {
      if (atom !== 'C') continue; // 13C only

      let bestShift = null;
      let bestHose = null;

      // Try spheres from highest to lowest (most specific first)
      for (const hose of codes) {
        const result = queryHose(hose);
        if (result && result.nucleus === '13C') {
          bestShift = result.avgShift;
          bestHose = hose;
          break; // Use the most specific match
        }
      }

      if (bestShift !== null) {
        shifts.push({
          shift: bestShift,
          atom,
          atomIndex,
          hose: bestHose,
        });
      }
    }

    // Sort by shift (high to low, NMR convention)
    shifts.sort((a, b) => b.shift - a.shift);

    return { shifts, error: null };
  } catch (err) {
    return { shifts: [], error: err.message };
  }
}
