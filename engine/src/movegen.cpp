#include "movegen.h"
#include "history.h"
#include <algorithm>

// ============================================================
// Internal generation helpers
// ============================================================

// What a generation pass should produce.
//   GEN_TACTICAL : captures, en passant and queen promotions (everything that
//                  changes material — this is what quiescence search looks at)
//   GEN_QUIET    : everything else (including under-promotions by push)
//   GEN_ALL      : both
enum GenMode { GEN_TACTICAL, GEN_QUIET, GEN_ALL };

static void addPawnMoves(const Position& pos, MoveList& list, GenMode mode) {
    Color us   = pos.sideToMove();
    Color them = ~us;

    Bitboard pawns = pos.pieces(us, PAWN);
    Bitboard occ   = pos.pieces();
    Bitboard enemy = pos.pieces(them);

    const int push_dir = (us == WHITE) ? NORTH : SOUTH;
    const bool tactical = (mode != GEN_QUIET);
    const bool quiet    = (mode != GEN_TACTICAL);

    Bitboard promo_pawns = pawns & RankBB[us == WHITE ? RANK_7 : RANK_2];
    Bitboard other_pawns = pawns & ~promo_pawns;

    // ---- Promotion pushes: queen is tactical, under-promotions are quiet ----
    {
        Bitboard push1 = (us == WHITE ? shift<NORTH>(promo_pawns) : shift<SOUTH>(promo_pawns)) & ~occ;
        while (push1) {
            Square to = popLSB(push1);
            Square from = Square(to - push_dir);
            if (tactical)
                list.add(makeMove(from, to, makePiece(us, PAWN), NO_PIECE, QUEEN, MF_PROMOTION));
            if (quiet)
                for (PieceType pt : {KNIGHT, ROOK, BISHOP})
                    list.add(makeMove(from, to, makePiece(us, PAWN), NO_PIECE, pt, MF_PROMOTION));
        }
    }

    if (tactical) {
        const int dir_l = (us == WHITE) ? NORTH_WEST : SOUTH_WEST;
        const int dir_r = (us == WHITE) ? NORTH_EAST : SOUTH_EAST;

        // ---- Promotion captures ----
        Bitboard att_l = (us == WHITE ? shift<NORTH_WEST>(promo_pawns) : shift<SOUTH_WEST>(promo_pawns)) & enemy;
        Bitboard att_r = (us == WHITE ? shift<NORTH_EAST>(promo_pawns) : shift<SOUTH_EAST>(promo_pawns)) & enemy;
        while (att_l) {
            Square to = popLSB(att_l);
            Square from = Square(int(to) - dir_l);
            Piece cap = pos.pieceOn(to);
            for (PieceType pt : {QUEEN, KNIGHT, ROOK, BISHOP})
                list.add(makeMove(from, to, makePiece(us, PAWN), cap, pt, MF_PROMOTION));
        }
        while (att_r) {
            Square to = popLSB(att_r);
            Square from = Square(int(to) - dir_r);
            Piece cap = pos.pieceOn(to);
            for (PieceType pt : {QUEEN, KNIGHT, ROOK, BISHOP})
                list.add(makeMove(from, to, makePiece(us, PAWN), cap, pt, MF_PROMOTION));
        }

        // ---- Ordinary captures ----
        att_l = (us == WHITE ? shift<NORTH_WEST>(other_pawns) : shift<SOUTH_WEST>(other_pawns)) & enemy;
        att_r = (us == WHITE ? shift<NORTH_EAST>(other_pawns) : shift<SOUTH_EAST>(other_pawns)) & enemy;
        while (att_l) {
            Square to = popLSB(att_l);
            list.add(makeMove(Square(int(to) - dir_l), to, makePiece(us, PAWN), pos.pieceOn(to)));
        }
        while (att_r) {
            Square to = popLSB(att_r);
            list.add(makeMove(Square(int(to) - dir_r), to, makePiece(us, PAWN), pos.pieceOn(to)));
        }

        // ---- En passant ----
        if (pos.epSquare() != SQ_NONE) {
            Square ep = pos.epSquare();
            Bitboard ep_pawns = other_pawns & BB::PawnAttacks[them][ep];
            while (ep_pawns) {
                Square from = popLSB(ep_pawns);
                list.add(makeMove(from, ep, makePiece(us, PAWN),
                                  makePiece(them, PAWN), NO_PIECE_TYPE, MF_EN_PASSANT));
            }
        }
    }

    if (!quiet) return;

    // ---- Quiet pawn moves ----
    Bitboard push1 = (us == WHITE ? shift<NORTH>(other_pawns) : shift<SOUTH>(other_pawns)) & ~occ;
    Bitboard push2 = (us == WHITE ? shift<NORTH>(push1 & Rank3BB) : shift<SOUTH>(push1 & Rank6BB)) & ~occ;

    while (push1) {
        Square to = popLSB(push1);
        list.add(makeMove(Square(to - push_dir), to, makePiece(us, PAWN)));
    }
    while (push2) {
        Square to = popLSB(push2);
        list.add(makeMove(Square(to - push_dir * 2), to, makePiece(us, PAWN),
                          NO_PIECE, NO_PIECE_TYPE, MF_DOUBLE_PUSH));
    }
}

static Bitboard targetMask(const Position& pos, GenMode mode) {
    Color us = pos.sideToMove();
    if (mode == GEN_TACTICAL) return pos.pieces(~us);
    if (mode == GEN_QUIET)    return ~pos.pieces();
    return ~pos.pieces(us);
}

static void addPieceMoves(const Position& pos, MoveList& list, PieceType pt, GenMode mode) {
    Color us    = pos.sideToMove();
    Bitboard bb = pos.pieces(us, pt);
    Bitboard occ = pos.pieces();
    Bitboard targets = targetMask(pos, mode);

    while (bb) {
        Square from = popLSB(bb);
        Bitboard atk = BB::attacks(pt, from, occ) & targets;
        while (atk) {
            Square to = popLSB(atk);
            list.add(makeMove(from, to, makePiece(us, pt), pos.pieceOn(to)));
        }
    }
}

static void addKingMoves(const Position& pos, MoveList& list, GenMode mode) {
    Color  us   = pos.sideToMove();
    Square from = pos.kingSquare(us);
    Bitboard occ = pos.pieces();
    Bitboard atk = BB::KingAttacks[from] & targetMask(pos, mode);

    while (atk) {
        Square to = popLSB(atk);
        list.add(makeMove(from, to, makePiece(us, KING), pos.pieceOn(to)));
    }

    if (mode != GEN_TACTICAL && !pos.isInCheck()) {
        for (int side = 0; side < 2; side++) {
            const int cr_idx = us * 2 + side;
            if (!pos.canCastle(CastlingRights(1 << cr_idx)) || (CastlingPath[cr_idx] & occ))
                continue;
            if (pos.pieceOn(CastlingRookFrom[cr_idx]) != makePiece(us, ROOK))
                continue;
            // King must not pass through or land on an attacked square
            bool attacked = false;
            Bitboard path = CastlingKingPath[cr_idx];
            while (path)
                if (pos.isSquareAttacked(popLSB(path), ~us)) { attacked = true; break; }
            if (!attacked)
                list.add(makeMove(from, CastlingKingTo[cr_idx], makePiece(us, KING),
                                  NO_PIECE, NO_PIECE_TYPE, MF_CASTLING));
        }
    }
}

static void generate(const Position& pos, MoveList& list, GenMode mode) {
    addPawnMoves(pos, list, mode);
    addPieceMoves(pos, list, KNIGHT, mode);
    addPieceMoves(pos, list, BISHOP, mode);
    addPieceMoves(pos, list, ROOK,   mode);
    addPieceMoves(pos, list, QUEEN,  mode);
    addKingMoves(pos, list, mode);
}

// ============================================================
// Public generation functions
// ============================================================

void generateAllMoves(const Position& pos, MoveList& list) { generate(pos, list, GEN_ALL); }
void generateCaptures(const Position& pos, MoveList& list) { generate(pos, list, GEN_TACTICAL); }
void generateQuiets(const Position& pos, MoveList& list)   { generate(pos, list, GEN_QUIET); }
void generateEvasions(const Position& pos, MoveList& list) { generate(pos, list, GEN_ALL); }

int countLegalMoves(Position& pos) {
    MoveList list;
    generateAllMoves(pos, list);
    int legal = 0;
    StateInfo si;
    for (int i = 0; i < list.size; i++) {
        if (pos.isLegal(list.moves[i])) {
            pos.makeMove(list.moves[i], si);
            legal++;
            pos.unmakeMove(list.moves[i]);
        }
    }
    return legal;
}

// ============================================================
// MovePicker implementation
//
// One move list is reused for every stage (tactical moves first, then quiets),
// so a picker costs ~2 KB of stack instead of ~6 KB.  The TT move, killers and
// counter move are validated against the board up front and stored in the
// generator's encoding, so "already searched" comparisons are exact.
// ============================================================

MovePicker::MovePicker(const Position& pos, Move ttMove, Move killer1, Move killer2,
                       Move counter, const History& history, int depth)
    : pos_(pos), history_(&history)
{
    (void)depth;
    inCheck_ = pos.isInCheck();
    ttMove_  = pos.resolveMove(ttMove);

    auto quietRefutation = [&](Move m) {
        Move r = pos.resolveMove(m);
        return (r.isNone() || r.isCapture() || r.isPromotion() || r == ttMove_) ? Move::none() : r;
    };
    killer1_ = quietRefutation(killer1);
    killer2_ = quietRefutation(killer2);
    if (killer2_ == killer1_) killer2_ = Move::none();
    counter_ = quietRefutation(counter);
    if (counter_ == killer1_ || counter_ == killer2_) counter_ = Move::none();

    stage_ = inCheck_ ? STAGE_EVASION_TT : STAGE_TT;
}

MovePicker::MovePicker(const Position& pos, Move ttMove, int qs_depth)
    : pos_(pos), history_(nullptr),
      killer1_(Move::none()), killer2_(Move::none()), counter_(Move::none())
{
    (void)qs_depth;
    inCheck_ = pos.isInCheck();
    ttMove_  = pos.resolveMove(ttMove);
    // Outside check, quiescence only ever looks at material-changing moves.
    if (!inCheck_ && !ttMove_.isNone() && !ttMove_.isCapture()
        && !(ttMove_.isPromotion() && ttMove_.promotion() == QUEEN))
        ttMove_ = Move::none();
    stage_ = inCheck_ ? STAGE_EVASION_TT : STAGE_QS_TT;
}

int MovePicker::mvvLva(Move m) const {
    PieceType atk = typeOf(m.piece());
    PieceType vic = typeOf(m.captured());
    if (vic == NO_PIECE_TYPE) return 0;
    return MVV_LVA[vic][atk - 1];
}

void MovePicker::scoreCaptures() {
    for (int i = 0; i < list_.size; i++) {
        Move m = list_.moves[i];
        int score = mvvLva(m);
        if (m.isPromotion()) score += (m.promotion() == QUEEN) ? 8000 : -2000;
        if (history_)
            score += history_->capture.get(m.piece(), m.to(), typeOf(m.captured())) / 16;
        list_.scores[i] = score;
    }
}

void MovePicker::scoreQuiets() {
    if (!history_) return;
    Color us = pos_.sideToMove();
    for (int i = 0; i < list_.size; i++) {
        Move m = list_.moves[i];
        list_.scores[i] = history_->getHistory(us, m.from(), m.to())
                        + history_->cont1.get(m.piece(), m.to())
                        + history_->cont2.get(m.piece(), m.to());
    }
}

Move MovePicker::next(bool skipQuiets) {
    while (true) {
        switch (stage_) {

        case STAGE_TT:
            stage_ = STAGE_INIT_CAPTURES;
            if (!ttMove_.isNone()) return ttMove_;
            break;

        case STAGE_INIT_CAPTURES:
            list_.size = 0;
            generateCaptures(pos_, list_);
            scoreCaptures();
            idx_ = 0;
            stage_ = STAGE_GOOD_CAPTURES;
            break;

        case STAGE_GOOD_CAPTURES:
            while (idx_ < list_.size) {
                Move m = list_.pick(idx_++);
                if (m == ttMove_) continue;
                if (badCount_ >= MAX_BAD || pos_.seeGe(m, 0)) return m;
                bad_[badCount_++] = m;   // losing capture — try it after the quiets
            }
            stage_ = STAGE_KILLER1;
            break;

        case STAGE_KILLER1:
            stage_ = STAGE_KILLER2;
            if (!skipQuiets && !killer1_.isNone()) return killer1_;
            break;

        case STAGE_KILLER2:
            stage_ = STAGE_COUNTER;
            if (!skipQuiets && !killer2_.isNone()) return killer2_;
            break;

        case STAGE_COUNTER:
            stage_ = STAGE_INIT_QUIETS;
            if (!skipQuiets && !counter_.isNone()) return counter_;
            break;

        case STAGE_INIT_QUIETS:
            list_.size = 0;
            if (!skipQuiets) {
                generateQuiets(pos_, list_);
                scoreQuiets();
            }
            idx_ = 0;
            stage_ = STAGE_QUIETS;
            break;

        case STAGE_QUIETS:
            if (!skipQuiets) {
                while (idx_ < list_.size) {
                    Move m = list_.pick(idx_++);
                    if (m == ttMove_ || m == killer1_ || m == killer2_ || m == counter_)
                        continue;
                    return m;
                }
            }
            stage_ = STAGE_BAD_CAPTURES;
            idx_ = 0;
            break;

        case STAGE_BAD_CAPTURES:
            if (idx_ < badCount_) return bad_[idx_++];
            stage_ = STAGE_DONE;
            break;

        case STAGE_DONE:
            return Move::none();

        // ---- Quiescence ----
        case STAGE_QS_TT:
            stage_ = STAGE_QS_INIT_CAPTURES;
            if (!ttMove_.isNone()) return ttMove_;
            break;

        case STAGE_QS_INIT_CAPTURES:
            list_.size = 0;
            generateCaptures(pos_, list_);
            scoreCaptures();
            idx_ = 0;
            stage_ = STAGE_QS_CAPTURES;
            break;

        case STAGE_QS_CAPTURES:
            while (idx_ < list_.size) {
                Move m = list_.pick(idx_++);
                if (m == ttMove_) continue;
                return m;
            }
            stage_ = STAGE_QS_DONE;
            break;

        case STAGE_QS_DONE:
            return Move::none();

        // ---- Evasions ----
        case STAGE_EVASION_TT:
            stage_ = STAGE_EVASION_INIT;
            if (!ttMove_.isNone()) return ttMove_;
            break;

        case STAGE_EVASION_INIT:
            list_.size = 0;
            generateEvasions(pos_, list_);
            for (int i = 0; i < list_.size; i++) {
                Move m = list_.moves[i];
                if (m.isCapture())
                    list_.scores[i] = mvvLva(m) + 1000000;
                else if (history_)
                    list_.scores[i] = history_->getHistory(pos_.sideToMove(), m.from(), m.to());
                else
                    list_.scores[i] = 0;
            }
            idx_ = 0;
            stage_ = STAGE_EVASIONS;
            break;

        case STAGE_EVASIONS:
            while (idx_ < list_.size) {
                Move m = list_.pick(idx_++);
                if (m == ttMove_) continue;
                return m;
            }
            stage_ = STAGE_EVASION_DONE;
            break;

        case STAGE_EVASION_DONE:
            return Move::none();

        default:
            return Move::none();
        }
    }
}
