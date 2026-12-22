#include "evaluate.h"
#include <algorithm>
#include <cstdlib>

// ============================================================
// Piece-square tables (from white's perspective, rank 1 at bottom)
// Values are [mg, eg] — will be mirrored for black
// Layout: a1=0 ... h8=63
// ============================================================

// Helper macro for defining PST in human-readable rank order (rank 8 first)
#define S(mg, eg) TaperedScore{mg, eg}

static const TaperedScore PawnPST[64] = {
    S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0),
    S( 98,178), S(134,173), S( 61,158), S( 95,134), S( 68,147), S(126,132), S( 34,165), S(-11,187),
    S( -6, 94), S(  7, 100), S( 26, 85), S( 31, 67), S( 65, 56), S( 56, 53), S( 25, 82), S(-20, 84),
    S(-14, 32), S( 13, 24), S(  6, 13), S( 21,  5), S( 23, -2), S( 12,  4), S( 17, 17), S(-23, 17),
    S(-27, 13), S( -2,  9), S( -5, -3), S( 12, -7), S( 17, -7), S(  6, -8), S( 10,  3), S(-25, -1),
    S(-26,  4), S( -4,  7), S( -4, -6), S(-10,  1), S(  3,  0), S(  3, -5), S( 33, -1), S(-12, -8),
    S(-35,  13), S( -1, 8), S(-20,  8), S(-23,  10), S(-15,  13), S( 24,  0), S( 38,  2), S(-22,  -7),
    S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0), S(  0,  0),
};

static const TaperedScore KnightPST[64] = {
    S(-167,-58), S(-89,-38), S(-34,-13), S(-49,-28), S( 61,-31), S(-97,-27), S(-15,-63), S(-107,-99),
    S( -73,-25), S(-41, -8), S( 72,-25), S( 36,  6), S( 23,  5), S( 62,-16), S(  7,-16), S( -17,-58),
    S( -47,-24), S( 60,-20), S( 37, 10), S( 65,  9), S( 84, -1), S(129, -9), S( 73,-19), S(  44,-41),
    S(  -9,-17), S( 17,  3), S( 19, 22), S( 53, 22), S( 37, 22), S( 69, 11), S( 18,  8), S(  22,-18),
    S( -13,-18), S(  4, -6), S( 16, 16), S( 13, 25), S( 28, 16), S( 19, 17), S( 21,  4), S(  -8,-18),
    S( -23,-23), S( -9, -3), S( 12, -1), S( 10, 15), S( 19, 10), S( 17, -3), S( 25,-20), S( -16,-22),
    S( -29,-42), S(-53,-20), S(-12,-10), S( -3, -5), S( -1, -2), S( 18,-20), S(-14,-23), S( -19,-44),
    S(-105,-29), S(-21,-51), S(-58,-23), S(-33,-15), S(-17,-22), S(-28,-18), S(-19,-50), S( -23,-64),
};

static const TaperedScore BishopPST[64] = {
    S(-29,-14), S(  4,-21), S(-82,-11), S(-37, -8), S(-25, -7), S(-42, -9), S(  7,-17), S( -8,-24),
    S(-26, -8), S( 16, -4), S(-18,  7), S(-13, -12), S( 30,  0), S( 59, -3), S( 18, -9), S(-47,-21),
    S(-16,  2), S( 37, -8), S( 43,  0), S( 40,  1), S( 35,  2), S( 50, 6), S( 37,  0), S( -2,  4),
    S( -4, -3), S(  5, 9), S( 19, 12), S( 50, 9), S( 37,  14), S( 37,  10), S(  7,  3), S( -2,  2),
    S( -6, -6), S( 13,  3), S( 13, 13), S( 26, 19), S( 34, 7), S( 12, 10), S( 10,  -3), S(  4, -9),
    S(  0, -12), S( 15,  -3), S( 15,  8), S( 15, 10), S( 14, 13), S( 27,  3), S( 18,-7), S( 10,-15),
    S(  4,-14), S( 15,-18), S( 16, -7), S(  0, -1), S(  7,  4), S( 21, -9), S( 33,-15), S(  1,-27),
    S(-33,-23), S( -3, -9), S(-14,-23), S(-21,-5), S(-13, -9), S(-12,-16), S(-39,-5), S( -21,-17),
};

static const TaperedScore RookPST[64] = {
    S( 32, 13), S( 42, 10), S( 32, 18), S( 51, 15), S( 63, 12), S(  9, 12), S( 31,  8), S( 43,  5),
    S( 27, 11), S( 32, 13), S( 58, 13), S( 62, 11), S( 80,  -3), S( 67,  3), S( 26,  8), S( 44,  3),
    S( -5,  7), S( 19,  7), S( 26,  7), S( 36,  5), S( 17,  4), S( 45, -3), S( 61, -5), S( 16, -3),
    S(-24,  4), S(-11,  3), S(  7, 13), S( 26, 1), S( 24,  2), S( 35,  1), S( -8, -1), S(-20,  2),
    S(-36,  3), S(-26,  5), S(-12,  8), S( -1,  4), S(  9, -5), S( -7,  -6), S(  6, -8), S(-23,-11),
    S(-45, -4), S(-25,  0), S(-16, -5), S(-17, -1), S(  3, -7), S(  0, -12), S( -5, -8), S(-33,-16),
    S(-44, -6), S(-16, -6), S(-20,  0), S( -9,  2), S( -1,  -9), S( 11,-9), S( -6,-11), S(-71,-3),
    S(-19, -9), S(-13,  2), S(  1, 3), S( 17, -1), S( 16, -5), S(  7,-13), S(-37,  4), S(-26,-20),
};

static const TaperedScore QueenPST[64] = {
    S(-28, -9), S(  0, 22), S( 29, 22), S( 12, 27), S( 59, 27), S( 44, 19), S( 43, 10), S( 45, 20),
    S(-24,-17), S(-39, 20), S( -5, 32), S(  1, 41), S(-16, 58), S( 57, 25), S( 28, 30), S( 54, 0),
    S(-13,-20), S(-17,  6), S(  7,  9), S(  8, 49), S( 29, 47), S( 56, 35), S( 47, 19), S( 57,  9),
    S(-27,  3), S(-27, 22), S(-16, 24), S(-16, 45), S( -1, 57), S( 17, 40), S( -2, 57), S(  1, 36),
    S( -9, -18), S(-26, 28), S( -9, 19), S(-10, 47), S( -2, 31), S( -4, 34), S(  3, 39), S( -3, 23),
    S(-14,-16), S(  2,-27), S(-11, 15), S( -2,  6), S( -5,  9), S(  2, 17), S( 14,  10), S(  5,  5),
    S(-35,-22), S( -8,-23), S( 11,-30), S(  2,-16), S(  8,-16), S( 15,-23), S( -3,-36), S(  1,-32),
    S( -1,-33), S(-18,-28), S( -9,-22), S( 10,-43), S(-15,-5), S(-25,-32), S(-31,-20), S(-50,-41),
};

static const TaperedScore KingPST[64] = {
    S(-65,-74), S( 23,-35), S( 16,-18), S(-15,-18), S(-56,-11), S(-34, 15), S(  2,  4), S( 13,-17),
    S( 29,-12), S( -1, 17), S(-20, 14), S( -7, 17), S( -8, 17), S( -4, 38), S(-38, 23), S(-29, 11),
    S( -9, 10), S( 24, 17), S(  2, 23), S(-16, 15), S(-20, 20), S(  6, 45), S( 22, 44), S(-22, 13),
    S(-17, -8), S(-20, 22), S(-12, 24), S(-27, 27), S(-30, 23), S(-25, 33), S(-14, 26), S(-36,  3),
    S(-49,-18), S( -1, -4), S(-27, 21), S(-39, 24), S(-46, 27), S(-44, 23), S(-33,  9), S(-51,-11),
    S(-14,-19), S(-14, -3), S(-22, 11), S(-46, 21), S(-44, 23), S(-30, 16), S(-15,  7), S(-27, -9),
    S(  1,-27), S(  7,-11), S( -8,  4), S(-64, 13), S(-43, 14), S(-16,  4), S(  9, -5), S(  8,-17),
    S(-15,-53), S( 36,-34), S( 12,-21), S(-54, -11), S(-28,-28), S(-14,-14), S( 24,-24), S( 14,-43),
};

// Piece material values (tapered)
static const TaperedScore MaterialValue[PIECE_TYPE_NB] = {
    S(0, 0),      // NO_PIECE
    S(82, 94),    // PAWN
    S(337, 281),  // KNIGHT
    S(365, 297),  // BISHOP
    S(477, 512),  // ROOK
    S(1025, 936), // QUEEN
    S(0, 0),      // KING
};

// ============================================================
// PST access (auto-mirrors for black)
// White: use table as-is (a1=rank1 file a)
// Black: flip rank (XOR 56), negate
// ============================================================

static const TaperedScore* PiecePST[PIECE_TYPE_NB] = {
    nullptr, PawnPST, KnightPST, BishopPST, RookPST, QueenPST, KingPST
};

// Tables are written rank-8-first (human-readable), so white needs sq^56 to
// map LERF rank-1-first squares to the table. Black uses sq directly because
// black's rank-8 (high LERF index) maps naturally to the table's low indices.
inline TaperedScore pst(Color c, PieceType pt, Square s) {
    Square sq = (c == WHITE) ? Square(int(s) ^ 56) : s;
    return PiecePST[pt][sq];
}

// ============================================================
// Helpers
// ============================================================

// Dark squares: (file + rank) % 2 == 0 → a1, c1, e1, g1, b2, ...
static constexpr Bitboard DarkSquares  = 0xAA55AA55AA55AA55ULL;
static constexpr Bitboard LightSquares = 0x55AA55AA55AA55AAULL;
static constexpr Bitboard FileA = 0x0101010101010101ULL;
static constexpr Bitboard FileH = 0x8080808080808080ULL;

static inline Bitboard fileMask(int f)     { return FileA << f; }
static inline Bitboard adjacentFiles(int f) {
    return (f > 0 ? fileMask(f - 1) : 0) | (f < 7 ? fileMask(f + 1) : 0);
}
// All squares on ranks strictly in front of rank r, from colour c's point of view
static inline Bitboard ranksAhead(Color c, int r) {
    if (c == WHITE) return r >= 7 ? 0 : ~0ULL << (8 * (r + 1));
    return r <= 0 ? 0 : ~0ULL >> (8 * (8 - r));
}
static inline Bitboard pawnAttacksBB(Color c, Bitboard pawns) {
    return c == WHITE ? ((pawns & ~FileA) << 7) | ((pawns & ~FileH) << 9)
                      : ((pawns & ~FileA) >> 9) | ((pawns & ~FileH) >> 7);
}
static inline int relRank(Color c, Square s) { return c == WHITE ? rankOf(s) : 7 - rankOf(s); }
static inline int manhattan(Square a, Square b) {
    return std::abs(fileOf(a) - fileOf(b)) + std::abs(rankOf(a) - rankOf(b));
}
// 0 in the four centre squares … 6 in a corner
static inline int centreDistance(Square s) {
    int f = fileOf(s), r = rankOf(s);
    return std::max(3 - f, f - 4) + std::max(3 - r, r - 4);
}

// ============================================================
// Tunable weights
// ============================================================

static const TaperedScore MobilityWeight[PIECE_TYPE_NB] = {
    S(0,0), S(0,0), S(4,4), S(5,5), S(2,4), S(1,2), S(0,0)
};
static const int PassedMg[8] = { 0,  2,  5, 10, 20, 35,  55, 0 };
static const int PassedEg[8] = { 0,  5, 10, 20, 40, 70, 110, 0 };
static const int PassedKingWeight[8] = { 0, 0, 0, 1, 2, 3, 4, 0 };

static const TaperedScore Doubled       = S(-10, -20);
static const TaperedScore Isolated      = S(-10, -12);
static const TaperedScore Connected     = S(  7,   7);
static const TaperedScore BishopPair    = S( 30,  45);
static const TaperedScore BadBishopPawn = S( -2,  -4);
static const TaperedScore RookOpen      = S( 25,  10);
static const TaperedScore RookSemiOpen  = S( 12,   6);
static const TaperedScore RookOn7th     = S( 10,  25);
static const TaperedScore KnightOutpost = S( 25,  15);

// Threats are deliberately small: who can actually win material is the job of
// the search (quiescence resolves every capture).  These terms only say "this
// piece is under pressure and will cost time".
static const TaperedScore ThreatByPawn  = S(-35, -25);
static const TaperedScore ThreatByMinor = S(-25, -20);
static const TaperedScore HangingPiece  = S(-30, -25);
static const TaperedScore HangingPawn   = S( -5, -12);

static const int KingAttackWeight[PIECE_TYPE_NB] = { 0, 0, 2, 2, 3, 5, 0 };

// ============================================================
// The evaluation
// ============================================================

static int evalImpl(const Position& pos, EvalInfo& info) {
    const Color us = pos.sideToMove();
    const Bitboard occ = pos.pieces();

    int phase = 0;
    for (int pt = KNIGHT; pt <= QUEEN; pt++)
        phase += PhaseWeights[pt] * pos.count(PieceType(pt));
    info.phase = std::min(phase, MAX_PHASE);

    Bitboard pawnAtk[2], attacked[2], attackedNoKing[2], attackedByMinor[2];
    int kingAttackers[2] = {0, 0}, kingAttackUnits[2] = {0, 0};
    Bitboard kingZone[2];

    for (int ci = 0; ci < 2; ci++) {
        Color c = Color(ci);
        pawnAtk[ci] = pawnAttacksBB(c, pos.pieces(c, PAWN));
        Square ksq = pos.kingSquare(c);
        Bitboard zone = BB::KingAttacks[ksq] | squareBB(ksq);
        zone |= (c == WHITE) ? zone << 8 : zone >> 8;
        kingZone[ci] = zone;
        info.material[ci] = info.psqt[ci] = info.mobility[ci] = info.pawns[ci] = {};
        info.kingSafety[ci] = info.rooks[ci] = info.bishops[ci] = {};
        info.threats[ci] = info.coordination[ci] = {};
    }

    // ---- Pass 1: material, PST, mobility, piece terms, attack maps ----
    for (int ci = 0; ci < 2; ci++) {
        const Color c = Color(ci), them = ~c;
        const Bitboard own = pos.pieces(c);
        const Bitboard ourPawns = pos.pieces(c, PAWN), theirPawns = pos.pieces(them, PAWN);
        const Bitboard mobilityArea = ~own & ~pawnAtk[them];
        const Bitboard theirZone = kingZone[them];

        attackedNoKing[ci] = pawnAtk[ci];
        attackedByMinor[ci] = 0;

        for (int pt = PAWN; pt <= KING; pt++) {
            const PieceType ptype = PieceType(pt);
            Bitboard bb = pos.pieces(c, ptype);
            if (pt != KING) {
                int cnt = popcount(bb);
                info.material[ci].mg += cnt * MaterialValue[pt].mg;
                info.material[ci].eg += cnt * MaterialValue[pt].eg;
            }
            while (bb) {
                Square s = popLSB(bb);
                info.psqt[ci] += pst(c, ptype, s);
                if (pt == PAWN || pt == KING) continue;

                Bitboard atk = BB::attacks(ptype, s, occ);
                attackedNoKing[ci] |= atk;
                if (pt <= BISHOP) attackedByMinor[ci] |= atk;

                int mob = popcount(atk & mobilityArea);
                info.mobility[ci].mg += mob * MobilityWeight[pt].mg;
                info.mobility[ci].eg += mob * MobilityWeight[pt].eg;

                if (atk & theirZone) {
                    kingAttackers[ci]++;
                    kingAttackUnits[ci] += KingAttackWeight[pt];
                }

                const int f = fileOf(s);
                if (pt == ROOK) {
                    if (!(ourPawns & fileMask(f)))
                        info.rooks[ci] += (theirPawns & fileMask(f)) ? RookSemiOpen : RookOpen;
                    if (relRank(c, s) == 6
                        && (relRank(c, pos.kingSquare(them)) == 7
                            || (theirPawns & RankBB[c == WHITE ? RANK_7 : RANK_2])))
                        info.rooks[ci] += RookOn7th;
                } else if (pt == BISHOP) {
                    Bitboard colour = (squareBB(s) & LightSquares) ? LightSquares : DarkSquares;
                    int n = popcount(ourPawns & colour);
                    info.bishops[ci].mg += n * BadBishopPawn.mg;
                    info.bishops[ci].eg += n * BadBishopPawn.eg;
                } else if (pt == KNIGHT) {
                    int rr = relRank(c, s);
                    if (rr >= 3 && rr <= 5 && (pawnAtk[ci] & squareBB(s))
                        && !(theirPawns & adjacentFiles(f) & ranksAhead(c, rankOf(s))))
                        info.coordination[ci] += KnightOutpost;
                }
            }
        }
        if (pos.count(c, BISHOP) >= 2) info.bishops[ci] += BishopPair;
        attacked[ci] = attackedNoKing[ci] | BB::KingAttacks[pos.kingSquare(c)];
    }

    // ---- Pass 2: pawns, king safety, threats ----
    for (int ci = 0; ci < 2; ci++) {
        const Color c = Color(ci), them = ~c;
        const int ti = ci ^ 1;
        const Bitboard ourPawns = pos.pieces(c, PAWN), theirPawns = pos.pieces(them, PAWN);
        const Square ourK = pos.kingSquare(c), theirK = pos.kingSquare(them);

        // -- Pawn structure --
        Bitboard pp = ourPawns;
        while (pp) {
            Square s = popLSB(pp);
            const int f = fileOf(s), r = rankOf(s), rr = relRank(c, s);
            const Bitboard ahead = ranksAhead(c, r);

            if (ourPawns & fileMask(f) & ahead) info.pawns[ci] += Doubled;

            if (!(ourPawns & adjacentFiles(f)))
                info.pawns[ci] += Isolated;
            else if ((pawnAtk[ci] & squareBB(s)) || (ourPawns & adjacentFiles(f) & RankBB[r]))
                info.pawns[ci] += Connected;

            if (!(theirPawns & (fileMask(f) | adjacentFiles(f)) & ahead)) {
                // Passed pawn
                int mg = PassedMg[rr], eg = PassedEg[rr];
                Square stop = Square(int(s) + (c == WHITE ? 8 : -8));
                eg += (chebyshev(theirK, stop) * 4 - chebyshev(ourK, stop) * 2) * PassedKingWeight[rr];
                if (pawnAtk[ci] & squareBB(s)) eg += 5 + 3 * rr;          // protected passer
                if (pos.pieceOn(stop) == NO_PIECE) {
                    eg += 4 * rr;                                          // free to advance
                    if (!(attacked[ti] & squareBB(stop)) || (attacked[ci] & squareBB(stop)))
                        eg += 6 * rr;                                      // ...and safely
                } else if (colorOf(pos.pieceOn(stop)) == them) {
                    eg -= eg / 3;                                          // blockaded
                }

                // Rule of the square: in a pawn ending, a passer the enemy
                // king cannot catch is as good as a queen.
                if (pos.nonPawnMaterial(them) == 0 && !(pos.pieces(c) & fileMask(f) & ahead)) {
                    Square promo = makeSquare(File(f), c == WHITE ? RANK_8 : RANK_1);
                    int pawnDist = std::min(5, 7 - rr);
                    int kingDist = chebyshev(theirK, promo) - (us == them ? 1 : 0);
                    if (kingDist > pawnDist) eg += 600 - 40 * pawnDist;
                }
                info.pawns[ci].mg += mg;
                info.pawns[ci].eg += eg;
            }
        }

        // -- King safety (middlegame) --
        {
            const int kf = fileOf(ourK), kr = rankOf(ourK);
            int shelter = 0;
            for (int f = std::max(0, kf - 1); f <= std::min(7, kf + 1); f++) {
                Bitboard mine = ourPawns & fileMask(f) & (ranksAhead(c, kr) | RankBB[kr]);
                if (!mine) {
                    shelter -= (theirPawns & fileMask(f)) ? 22 : 36;   // semi-open / open file
                } else {
                    Square front = (c == WHITE) ? Square(lsb(mine)) : Square(msb(mine));
                    int d = std::abs(int(rankOf(front)) - kr);
                    shelter -= (d <= 1) ? 0 : (d == 2) ? 8 : 18;
                }
            }
            info.kingSafety[ci].mg += shelter;

            if (kingAttackers[ti] >= 2) {
                Bitboard weak = BB::KingAttacks[ourK] & attacked[ti] & ~attackedNoKing[ci];
                int units = kingAttackUnits[ti] + 2 * popcount(weak);
                int danger = std::min(600, units * units * 6 / 5);
                if (!pos.pieces(them, QUEEN)) danger /= 3;
                info.kingSafety[ci].mg -= danger;
            }
        }

        // -- Threats against our pieces --
        {
            const Bitboard pieces = pos.pieces(c) & ~ourPawns & ~squareBB(ourK);
            int n = popcount(pieces & pawnAtk[ti]);
            info.threats[ci].mg += n * ThreatByPawn.mg;
            info.threats[ci].eg += n * ThreatByPawn.eg;

            n = popcount((pos.pieces(c, ROOK) | pos.pieces(c, QUEEN)) & attackedByMinor[ti] & ~pawnAtk[ti]);
            info.threats[ci].mg += n * ThreatByMinor.mg;
            info.threats[ci].eg += n * ThreatByMinor.eg;

            const Bitboard undefended = attacked[ti] & ~attacked[ci];
            n = popcount(pieces & undefended & ~pawnAtk[ti]);
            info.threats[ci].mg += n * HangingPiece.mg;
            info.threats[ci].eg += n * HangingPiece.eg;

            n = popcount(ourPawns & undefended);
            info.threats[ci].mg += n * HangingPawn.mg;
            info.threats[ci].eg += n * HangingPawn.eg;
        }
    }

    // ---- Endgame knowledge ----
    const int npm[2]   = { pos.nonPawnMaterial(WHITE), pos.nonPawnMaterial(BLACK) };
    const int pawns[2] = { pos.count(WHITE, PAWN), pos.count(BLACK, PAWN) };
    const int matBal   = npm[0] + 100 * pawns[0] - npm[1] - 100 * pawns[1];
    const Color strong = matBal >= 0 ? WHITE : BLACK;
    const Color weak   = ~strong;

    // Mop-up: with a decisive material edge against a lone (or nearly lone)
    // king, push it to the edge and bring our king next to it.
    if (pawns[weak] == 0 && npm[strong] >= npm[weak] + 450) {
        const Square wk = pos.kingSquare(weak), sk = pos.kingSquare(strong);
        int drive = centreDistance(wk);
        if (npm[strong] == PieceValue[BISHOP] + PieceValue[KNIGHT] && npm[weak] == 0 && pawns[strong] == 0) {
            // K+B+N: only the corners of the bishop's colour are mating corners
            bool light = (pos.pieces(strong, BISHOP) & LightSquares) != 0;
            Square c1 = light ? SQ_H1 : SQ_A1, c2 = light ? SQ_A8 : SQ_H8;
            drive = 2 * (7 - std::min(chebyshev(wk, c1), chebyshev(wk, c2)));
        }
        info.coordination[strong].eg += 20 * drive + 8 * (14 - manhattan(wk, sk));
    }

    // ---- Combine ----
    TaperedScore total;
    for (int ci = 0; ci < 2; ci++) {
        TaperedScore side = info.material[ci] + info.psqt[ci] + info.pawns[ci]
                          + info.mobility[ci] + info.rooks[ci] + info.bishops[ci]
                          + info.kingSafety[ci] + info.coordination[ci] + info.threats[ci];
        if (ci == 0) total += side; else total -= side;
    }
    int result = (total.mg * info.phase + total.eg * (MAX_PHASE - info.phase)) / MAX_PHASE;

    // ---- Drawish endings: material that cannot force a win is scaled down ----
    {
        const Color lead = result >= 0 ? WHITE : BLACK;
        const Color trail = ~lead;
        int scale = 64;
        if (pawns[lead] == 0) {
            if (npm[lead] == 2 * PieceValue[KNIGHT] && pos.count(lead, KNIGHT) == 2 && pawns[trail] == 0)
                scale = 4;                                   // K+N+N cannot force mate
            else if (npm[lead] - npm[trail] <= 350 && npm[lead] < 1300)
                scale = 8;                                   // e.g. R v B, R+B v R, minor v nothing
        } else if (npm[WHITE] == PieceValue[BISHOP] && npm[BLACK] == PieceValue[BISHOP]
                   && pos.count(WHITE, BISHOP) == 1 && pos.count(BLACK, BISHOP) == 1
                   && bool(pos.pieces(WHITE, BISHOP) & LightSquares)
                      != bool(pos.pieces(BLACK, BISHOP) & LightSquares)) {
            scale = 32;                                      // opposite-coloured bishops
        }
        result = result * scale / 64;
    }

    // The closer the 50-move rule, the less an advantage is worth
    result = result * (200 - std::min(100, pos.halfMoveClock())) / 200;

    result += (us == WHITE) ? TEMPO : -TEMPO;
    return (us == WHITE) ? result : -result;
}

int evaluate(const Position& pos) {
    EvalInfo info;
    return evalImpl(pos, info);
}

int evaluateDetailed(const Position& pos, EvalInfo& info) {
    return evalImpl(pos, info);
}
