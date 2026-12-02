/** Domino (Double-6) Game Logic — TypeScript port of gameLogic.js */

export type Tile = [number, number];
export interface OpenEnds { left?: number; right?: number; }

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 10;
const MAX_HAND_SIZE = 7;
const DOUBLE_SIX_TILE_COUNT = 28;

const generateTiles = (): Tile[] => {
  const t: Tile[] = [];
  for (let i = 0; i <= 6; i++) for (let j = i; j <= 6; j++) t.push([i, j]);
  return t;
};

export const deal = (playerIds: string[]): { hands: Map<string, Tile[]>; boneyard: Tile[] } => {
  if (playerIds.length < MIN_PLAYERS || playerIds.length > MAX_PLAYERS) {
    throw new RangeError(`Domino requires between ${MIN_PLAYERS} and ${MAX_PLAYERS} players`);
  }
  const all = generateTiles().sort(() => Math.random() - 0.5);
  const hands = new Map<string, Tile[]>();
  // Double-six only has 28 tiles. Keep hands equal and non-empty for every
  // supported room size instead of exhausting the set after four players.
  const handSize = Math.min(MAX_HAND_SIZE, Math.floor(DOUBLE_SIX_TILE_COUNT / playerIds.length));
  playerIds.forEach(id => hands.set(id, all.splice(0, handSize)));
  return { hands, boneyard: all };
};

export const getStartingPlayerIndex = (playerIds: string[], hands: Map<string, Tile[]>): number => {
  let bestDouble = -1, idx = 0;
  playerIds.forEach((id, i) => {
    for (const [v1, v2] of hands.get(id) || []) {
      if (v1 === v2 && v1 > bestDouble) { bestDouble = v1; idx = i; }
    }
  });
  if (bestDouble !== -1) return idx;
  let maxSum = -1;
  playerIds.forEach((id, i) => { for (const [v1, v2] of hands.get(id) || []) if (v1 + v2 > maxSum) { maxSum = v1+v2; idx = i; } });
  return idx;
};

export const canPlayTile = (tile: Tile, openEnds: OpenEnds): boolean => {
  if (openEnds.left === undefined) return true;
  const [v1, v2] = tile;
  return v1 === openEnds.left || v2 === openEnds.left || v1 === openEnds.right || v2 === openEnds.right;
};

export const hasValidMoves = (hand: Tile[], openEnds: OpenEnds): boolean => hand.some(t => canPlayTile(t, openEnds));

/**
 * Mongo may hand back an unset `open_ends` subdocument as undefined, {} or
 * with null fields. Normalise so `canPlayTile` treats an empty board correctly.
 */
export const normalizeOpenEnds = (openEnds: { left?: number | null; right?: number | null } | null | undefined): OpenEnds => {
  const left = openEnds?.left;
  const right = openEnds?.right;
  if (left === undefined || left === null || right === undefined || right === null) return {};
  return { left: Number(left), right: Number(right) };
};

/** A tile payload is exactly two integers in [0, 6]. */
export const isValidTilePayload = (tile: unknown): tile is Tile =>
  Array.isArray(tile) &&
  tile.length === 2 &&
  tile.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6);

export const isValidSide = (side: unknown): side is 'left' | 'right' => side === 'left' || side === 'right';

export type TurnActionCheck = { allowed: true } | { allowed: false; reason: 'has_playable_tile' | 'boneyard_not_empty' | 'boneyard_empty' };

/** Pass is only legal when the player holds no playable tile AND the boneyard is empty. */
export const canPass = (hand: Tile[], openEnds: OpenEnds, boneyardCount: number): TurnActionCheck => {
  if (hasValidMoves(hand, openEnds)) return { allowed: false, reason: 'has_playable_tile' };
  if (boneyardCount > 0) return { allowed: false, reason: 'boneyard_not_empty' };
  return { allowed: true };
};

/** Draw is only legal when the player holds no playable tile and the boneyard has tiles (matches the PWA UI). */
export const canDraw = (hand: Tile[], openEnds: OpenEnds, boneyardCount: number): TurnActionCheck => {
  if (boneyardCount <= 0) return { allowed: false, reason: 'boneyard_empty' };
  if (hasValidMoves(hand, openEnds)) return { allowed: false, reason: 'has_playable_tile' };
  return { allowed: true };
};

export const validateMove = (tile: Tile, side: 'left' | 'right', openEnds: OpenEnds): { valid: boolean; flippedTile: Tile; side: string } => {
  if (openEnds.left === undefined) return { valid: true, flippedTile: tile, side: 'left' };
  const [v1, v2] = tile;
  let valid = false, flippedTile: Tile = [...tile] as Tile;
  if (side === 'left') {
    if (v2 === openEnds.left) valid = true;
    else if (v1 === openEnds.left) { valid = true; flippedTile = [v2, v1]; }
  } else {
    if (v1 === openEnds.right) valid = true;
    else if (v2 === openEnds.right) { valid = true; flippedTile = [v2, v1]; }
  }
  return { valid, flippedTile, side };
};

export const calculateHandScore = (hand: Tile[]): number => hand.reduce((s, [v1, v2]) => s + v1 + v2, 0);

/** Returns the next player index that is not eliminated, wrapping around. */
export const getNextActivePlayerIndex = (
  currentIndex: number,
  playerIds: string[],
  eliminatedPlayers: string[],
): number => {
  const total = playerIds.length;
  let next = (currentIndex + 1) % total;
  for (let i = 0; i < total; i++) {
    if (!eliminatedPlayers.includes(playerIds[next].toString())) return next;
    next = (next + 1) % total;
  }
  return next; // fallback — should never happen
};

export const getDominoGameResult = (
  hands: Map<string, Tile[]>,
  consecutive_passes: number,
  playerIds: string[],
  eliminatedPlayers: string[] = [],
): { finished: boolean; winner?: string | null; reason?: string } => {
  const activePlayers = playerIds.filter(id => !eliminatedPlayers.includes(id.toString()));

  // If only 1 active player remains, they win
  if (activePlayers.length <= 1 && activePlayers.length > 0) {
    return { finished: true, winner: activePlayers[0], reason: 'last_standing' };
  }

  // Check if any active player emptied their hand
  for (const id of activePlayers) {
    if ((hands.get(id.toString()) || []).length === 0) return { finished: true, winner: id, reason: 'empty_hand' };
  }

  // Blocked game: all active players passed consecutively
  if (consecutive_passes >= activePlayers.length) {
    let minScore = Infinity, winners: string[] = [];
    for (const id of activePlayers) {
      const score = calculateHandScore(hands.get(id.toString()) || []);
      if (score < minScore) { minScore = score; winners = [id]; }
      else if (score === minScore) winners.push(id);
    }
    return winners.length === 1
      ? { finished: true, winner: winners[0], reason: 'blocked_game' }
      : { finished: true, winner: null, reason: 'draw' };
  }
  return { finished: false };
};
