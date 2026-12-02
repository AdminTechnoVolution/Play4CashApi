import {
  canJumpFurther,
  getJumpDestinations,
  getJumpedSquare,
  HalmaBoard,
  isValidJump,
  isValidStep,
  P1_KING,
  P1_NORMAL,
  P2_KING,
  P2_NORMAL,
} from './halma-game.logic';

const emptyBoard = (): HalmaBoard => Array.from({ length: 8 }, () => Array(8).fill(0));

describe('halma (checkers) logic', () => {
  describe('isValidJump ownership', () => {
    it('allows a player to jump an opponent piece with their own piece', () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL;
      b[3][2] = P2_NORMAL;
      expect(isValidJump(b, 2, 1, 4, 3, 1)).toBe(true);
    });

    it("rejects jumping with the OPPONENT's piece", () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL; // P1 piece
      b[3][2] = P2_NORMAL;
      // Player 2 tries to move P1's piece over its own piece.
      expect(isValidJump(b, 2, 1, 4, 3, 2)).toBe(false);
    });

    it('rejects opponent piece A jumping over opponent piece B', () => {
      const b = emptyBoard();
      b[5][2] = P2_NORMAL; // A
      b[4][3] = P2_NORMAL; // B
      // Player 1 tries to use P2's piece to capture P2's other piece.
      expect(isValidJump(b, 5, 2, 3, 4, 1)).toBe(false);
    });

    it('allows hopping over your own piece (no capture), matching the PWA rules', () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL;
      b[3][2] = P1_NORMAL;
      expect(isValidJump(b, 2, 1, 4, 3, 1)).toBe(true);
      // ...but the opponent cannot use that same piece to hop.
      expect(isValidJump(b, 2, 1, 4, 3, 2)).toBe(false);
    });

    it('rejects jumping over a piece already pending capture', () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL;
      b[3][2] = P2_NORMAL;
      expect(isValidJump(b, 2, 1, 4, 3, 1, [[3, 2]])).toBe(false);
    });

    it('rejects a jump over an empty square', () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL;
      expect(isValidJump(b, 2, 1, 4, 3, 1)).toBe(false);
    });

    it('allows normal pieces to jump backwards (same 4 directions as steps, matching the PWA)', () => {
      const b = emptyBoard();
      b[4][3] = P1_NORMAL;
      b[3][2] = P2_NORMAL;
      expect(isValidJump(b, 4, 3, 2, 1, 1)).toBe(true);
      expect(isValidStep(b, 4, 3, 3, 4, 1)).toBe(true);
    });

    it('rejects out-of-range and non-integer coordinates', () => {
      const b = emptyBoard();
      b[2][1] = P1_NORMAL;
      b[3][2] = P2_NORMAL;
      expect(isValidJump(b, -1, 0, 1, 2, 1)).toBe(false);
      expect(isValidJump(b, 2, 1, 4.5 as any, 3, 1)).toBe(false);
      expect(isValidStep(b, 8, 1, 7, 2, 1)).toBe(false);
      expect(isValidStep(b, NaN, 1, 3, 0, 1)).toBe(false);
    });
  });

  describe('king flying jumps', () => {
    it('captures exactly one opponent piece and lands anywhere behind it', () => {
      const b = emptyBoard();
      b[0][1] = P1_KING;
      b[3][4] = P2_NORMAL;
      expect(isValidJump(b, 0, 1, 4, 5, 1)).toBe(true);
      expect(isValidJump(b, 0, 1, 5, 6, 1)).toBe(true);
      expect(getJumpedSquare(b, 0, 1, 5, 6)).toEqual([3, 4]);
    });

    it('lets a king hop its own piece but never over two pieces', () => {
      const b = emptyBoard();
      b[0][1] = P1_KING;
      b[2][3] = P1_NORMAL;
      expect(isValidJump(b, 0, 1, 3, 4, 1)).toBe(true);
      b[2][3] = P2_NORMAL;
      b[3][4] = P2_NORMAL;
      expect(isValidJump(b, 0, 1, 4, 5, 1)).toBe(false);
    });

    it('rejects the opponent moving my king', () => {
      const b = emptyBoard();
      b[7][0] = P2_KING;
      b[5][2] = P1_NORMAL;
      expect(isValidJump(b, 7, 0, 4, 3, 1)).toBe(false);
      expect(isValidJump(b, 7, 0, 4, 3, 2)).toBe(true);
    });
  });

  describe('chain detection', () => {
    it('detects further jumps over own pieces and opponent pieces not pending capture', () => {
      const b = emptyBoard();
      b[4][3] = P1_NORMAL;
      b[5][4] = P2_NORMAL;
      b[3][2] = P1_NORMAL; // own piece: hop allowed
      expect(getJumpDestinations(b, 4, 3)).toEqual([[2, 1], [6, 5]]);
      expect(canJumpFurther(b, 4, 3)).toBe(true);
      // Pending capture excluded; the own-piece hop remains.
      expect(getJumpDestinations(b, 4, 3, [[5, 4]])).toEqual([[2, 1]]);
      b[3][2] = 0;
      expect(canJumpFurther(b, 4, 3, [[5, 4]])).toBe(false);
    });
  });
});
