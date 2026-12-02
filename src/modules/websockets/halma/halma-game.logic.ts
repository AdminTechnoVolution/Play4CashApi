/** Halma game logic — Checkers-style variant */

const PLAYER_A_START_ROWS = [0, 1, 2];
const PLAYER_B_START_ROWS = [5, 6, 7];
const PLAYER_A_GOAL_ROWS = [5, 6, 7];
const PLAYER_B_GOAL_ROWS = [0, 1, 2];
const DIAGONAL_DIRECTIONS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];

export type HalmaBoard = number[][];

/** A square is dark if (row + col) is odd */
export const isDarkSquare = (r: number, c: number): boolean => (r + c) % 2 !== 0;

/**
 * 12 pieces per player, placed on dark squares in their first 3 rows.
 * P1 (rows 0-2): Row 0 → cols 1,3,5,7 | Row 1 → cols 0,2,4,6 | Row 2 → cols 1,3,5,7
 * P2 (rows 5-7): Row 5 → cols 0,2,4,6 | Row 6 → cols 1,3,5,7 | Row 7 → cols 0,2,4,6
 */
export const createHalmaBoard = (): HalmaBoard => {
  const b: HalmaBoard = Array.from({ length: 8 }, () => Array(8).fill(0));
  // Player 1: rows 0,1,2 on dark squares
  for (const c of [1, 3, 5, 7]) b[0][c] = 1;
  for (const c of [0, 2, 4, 6]) b[1][c] = 1;
  for (const c of [1, 3, 5, 7]) b[2][c] = 1;
  // Player 2: rows 5,6,7 on dark squares
  for (const c of [0, 2, 4, 6]) b[5][c] = 2;
  for (const c of [1, 3, 5, 7]) b[6][c] = 2;
  for (const c of [0, 2, 4, 6]) b[7][c] = 2;
  return b;
};

/** Constants for piece types */
export const P1_NORMAL = 1;
export const P2_NORMAL = 2;
export const P1_KING = 3;
export const P2_KING = 4;

const inBounds = (r: number, c: number) =>
  Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < 8 && c >= 0 && c < 8;
export const goalRowsForPlayer = (pNum: number) => pNum === 1 ? PLAYER_A_GOAL_ROWS : PLAYER_B_GOAL_ROWS;
export const isInGoalZone = (r: number, pNum: number) => goalRowsForPlayer(pNum).includes(r);

/**
 * Returns true if a piece belongs to the given player number.
 */
export const isOwner = (piece: number, pNum: number): boolean => {
  if (pNum === 1) return piece === P1_NORMAL || piece === P1_KING;
  if (pNum === 2) return piece === P2_NORMAL || piece === P2_KING;
  return false;
};

/** Player number (1 | 2) owning a piece, or 0 for an empty/unknown cell. */
export const ownerOf = (piece: number): 0 | 1 | 2 => {
  if (piece === P1_NORMAL || piece === P1_KING) return 1;
  if (piece === P2_NORMAL || piece === P2_KING) return 2;
  return 0;
};

const isKingPiece = (piece: number) => piece === P1_KING || piece === P2_KING;

export type HalmaSquare = [number, number];

const isPending = (pending: ReadonlyArray<ReadonlyArray<number>> | undefined, r: number, c: number) =>
  !!pending?.some((p) => p && p[0] === r && p[1] === c);

/**
 * Simple move (all four diagonal directions, matching the PWA client):
 * - Normal: 1 diagonal step.
 * - King: Any distance, path must be clear.
 */
export const isValidStep = (b: HalmaBoard, fr: number, fc: number, tr: number, tc: number, pNum: number): boolean => {
  if (!inBounds(fr, fc) || !inBounds(tr, tc)) return false;
  const piece = b[fr][fc];
  if (!isOwner(piece, pNum)) return false;
  if (b[tr][tc] !== 0) return false;
  if (!isDarkSquare(tr, tc)) return false;

  const dr = tr - fr;
  const dc = tc - fc;
  const absDr = Math.abs(dr);
  const absDc = Math.abs(dc);

  if (absDr === 0 || absDr !== absDc) return false; // Must be diagonal

  if (isKingPiece(piece)) {
    // King: any distance, clear path
    const unitR = dr / absDr;
    const unitC = dc / absDc;
    for (let i = 1; i < absDr; i++) {
        if (b[fr + i * unitR][fc + i * unitC] !== 0) return false;
    }
    return true;
  }
  // Normal: 1 step
  return absDr === 1;
};

/**
 * Square of the single piece a jump from (fr,fc) to (tr,tc) passes over, or null
 * when the path does not contain exactly one piece.
 */
export const getJumpedSquare = (b: HalmaBoard, fr: number, fc: number, tr: number, tc: number): HalmaSquare | null => {
  if (!inBounds(fr, fc) || !inBounds(tr, tc)) return null;
  const dr = tr - fr;
  const dc = tc - fc;
  const absDr = Math.abs(dr);
  if (absDr < 2 || absDr !== Math.abs(dc)) return null;
  const unitR = dr / absDr;
  const unitC = dc / absDr;
  let found: HalmaSquare | null = null;
  for (let i = 1; i < absDr; i++) {
    const rr = fr + i * unitR;
    const cc = fc + i * unitC;
    if (b[rr][cc] !== 0) {
      if (found) return null; // more than one piece in the path
      found = [rr, cc];
    }
  }
  return found;
};

/**
 * Jump move (capture) by player `pNum`:
 * - The moving piece must belong to `pNum`.
 * - It must pass over exactly one piece: either the mover's OWN piece (a hop, no
 *   capture) or an OPPONENT piece not already pending capture this turn (captured).
 * - Normal: exactly 2 steps diagonally (any of the four directions, like steps).
 * - King: flying jump; any distance, landing anywhere behind the captured piece
 *   with the rest of the path clear.
 */
export const isValidJump = (
  b: HalmaBoard,
  fr: number,
  fc: number,
  tr: number,
  tc: number,
  pNum: number,
  pendingCaptures: ReadonlyArray<ReadonlyArray<number>> = [],
): boolean => {
  if (!inBounds(fr, fc) || !inBounds(tr, tc)) return false;
  const piece = b[fr][fc];
  if (!isOwner(piece, pNum)) return false;
  if (b[tr][tc] !== 0) return false;
  if (!isDarkSquare(tr, tc)) return false;

  const absDr = Math.abs(tr - fr);
  if (absDr !== Math.abs(tc - fc)) return false; // Must be diagonal
  if (!isKingPiece(piece) && absDr !== 2) return false;

  const jumped = getJumpedSquare(b, fr, fc, tr, tc);
  if (!jumped) return false;
  const [jr, jc] = jumped;
  const jumpedOwner = ownerOf(b[jr][jc]);
  if (jumpedOwner === 0) return false;
  if (jumpedOwner === pNum) return true; // hop over own piece: allowed, no capture
  return !isPending(pendingCaptures, jr, jc); // opponent piece: captured once only
};

export const getJumpDestinations = (
  b: HalmaBoard,
  r: number,
  c: number,
  pendingCaptures: ReadonlyArray<ReadonlyArray<number>> = [],
): HalmaSquare[] => {
  if (!inBounds(r, c)) return [];
  const piece = b[r][c];
  const pNum = ownerOf(piece);
  if (!pNum) return [];
  const dests: HalmaSquare[] = [];
  const maxDist = isKingPiece(piece) ? 7 : 2;
  for (const [dr, dc] of DIAGONAL_DIRECTIONS) {
    for (let dist = 2; dist <= maxDist; dist++) {
      const tr = r + dr * dist;
      const tc = c + dc * dist;
      if (!inBounds(tr, tc)) break;
      if (isValidJump(b, r, c, tr, tc, pNum, pendingCaptures)) dests.push([tr, tc]);
    }
  }
  return dests;
};

export const canJumpFurther = (
  b: HalmaBoard,
  r: number,
  c: number,
  pendingCaptures: ReadonlyArray<ReadonlyArray<number>> = [],
): boolean => getJumpDestinations(b, r, c, pendingCaptures).length > 0;

export const checkHalmaWin = (b: HalmaBoard, pNum: number): boolean => {
  const goalRows = goalRowsForPlayer(pNum);
  for (const r of goalRows) {
    for (let c = 0; c < 8; c++) {
      if (isDarkSquare(r, c) && b[r][c] !== pNum) return false;
    }
  }
  return true;
};
