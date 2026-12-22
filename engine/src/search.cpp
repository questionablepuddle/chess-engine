#include "search.h"
#include "movegen.h"
#include "evaluate.h"
#include "tt.h"
#include "syzygy.h"
#include <iostream>
#include <sstream>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <thread>
#include <vector>

// ============================================================
// LMR reduction table: reduction[depth][move_count]
// ============================================================

static int LMR[64][64];

static void initLMR() {
    for (int d = 1; d < 64; d++)
        for (int m = 1; m < 64; m++)
            LMR[d][m] = int(0.75 + std::log(d) * std::log(m) / 2.25);
}

static constexpr int ASPIRATION_DELTA = 20;

// A capture that loses less than this is still treated as an even trade
// (with N=320 and B=330 a bishop-for-knight trade has SEE -10; the margin
// keeps it classified as an even exchange).
static constexpr int SEE_EVEN = -30;

static inline bool isDecisive(int score) {
    return std::abs(score) >= TB_WIN_IN_MAX_PLY;
}

// ============================================================
// Static eval
// ============================================================

int SearchThread::staticEval(const Position& pos, SearchStack* ss) {
    int e = evaluate(pos);
    ss->staticEval = e;
    return e;
}

// ============================================================
// Tablebase probe shared by search and quiescence.
// Returns true and fills score/bound if the position is solved.
// ============================================================

static bool probeTablebase(const Position& pos, int ply, int& score, TTBound& bound) {
    if (Syzygy::MaxPieces <= 0 || pos.castlingRights() != 0) return false;
    const int pieces = popcount(pos.pieces());
    if (pieces < 2 || pieces > Syzygy::MaxPieces) return false;

    int wdl = Syzygy::probeWDL(pos);
    if (wdl == VALUE_NONE) return false;

    if (wdl > 1)       { score =  VALUE_TB_WIN - ply; bound = BOUND_LOWER; }
    else if (wdl < -1) { score = -VALUE_TB_WIN + ply; bound = BOUND_UPPER; }
    else               { score = VALUE_DRAW + wdl;    bound = BOUND_EXACT; }
    return true;
}

// ============================================================
// Quiescence search
//
// Only material-changing moves (captures, en passant, queen promotions) are
// searched, so the recursion is bounded by the material on the board.  When
// the side to move is in check there is no "stand pat": every evasion is
// searched and no legal move means checkmate.
// ============================================================

int SearchThread::qsearch(Position& pos, int alpha, int beta, int ply, SearchStack* ss) {
    nodes_++;
    if (checkStop()) return 0;

    if (pos.isDraw()) return VALUE_DRAW;

    const bool inCheck = pos.isInCheck();
    if (ply >= SearchStack::MAX_PLY - 1) return inCheck ? VALUE_DRAW : evaluate(pos);

    const bool pvNode = (beta - alpha > 1);

    // ---- TT lookup ----
    int ttScore = VALUE_NONE, ttEval = VALUE_NONE, ttDepth = 0;
    Move ttMove = Move::none();
    TTBound ttBound = BOUND_NONE;
    const bool ttHit = TT.probe(pos.key(), ply, ttScore, ttEval, ttMove, ttDepth, ttBound);

    if (!pvNode && ttHit) {
        if (ttBound == BOUND_EXACT)                     return ttScore;
        if (ttBound == BOUND_LOWER && ttScore >= beta)  return ttScore;
        if (ttBound == BOUND_UPPER && ttScore <= alpha) return ttScore;
    }

    // ---- Meet the endgame half-way ----
    // The capture that just happened dropped us into tablebase territory:
    // the exact result of this position is already known, so the forward
    // search stops here instead of guessing with the static evaluation.
    if (pos.capturedPiece() != NO_PIECE) {
        int tbScore; TTBound tbBound;
        if (probeTablebase(pos, ply, tbScore, tbBound)) {
            tbHits_++;
            TT.store(pos.key(), ply, tbScore, VALUE_NONE, Move::none(), 100, BOUND_EXACT);
            return tbScore;
        }
    }

    // ---- Stand pat ----
    int eval = VALUE_NONE;
    int bestScore = -VALUE_INFINITE;
    int futilityBase = -VALUE_INFINITE;

    if (!inCheck) {
        eval = (ttHit && ttEval != VALUE_NONE) ? ttEval : evaluate(pos);
        bestScore = eval;
        if (ttHit && !isDecisive(ttScore)
            && (ttBound == BOUND_EXACT
                || (ttBound == BOUND_LOWER && ttScore > bestScore)
                || (ttBound == BOUND_UPPER && ttScore < bestScore)))
            bestScore = ttScore;

        if (bestScore >= beta) {
            if (!ttHit)
                TT.store(pos.key(), ply, bestScore, eval, Move::none(), 0, BOUND_LOWER);
            return bestScore;
        }
        if (bestScore > alpha) alpha = bestScore;
        futilityBase = eval + 200;
    }

    Move bestMove = Move::none();
    const int originalAlpha = alpha;
    int moveCount = 0;

    MovePicker mp(pos, ttMove, 0);
    Move m;
    StateInfo si;

    while ((m = mp.next()) != Move::none()) {
        if (!pos.isLegal(m)) continue;
        moveCount++;

        if (!inCheck && bestScore > -TB_WIN_IN_MAX_PLY) {
            // Futility: even winning this piece for free cannot reach alpha
            if (!m.isPromotion()) {
                int futilityValue = futilityBase + PieceValue[typeOf(m.captured())];
                if (futilityValue <= alpha) {
                    bestScore = std::max(bestScore, futilityValue);
                    continue;
                }
            }
            // Captures with negative SEE lose material and are skipped
            if (!pos.seeGe(m, SEE_EVEN)) continue;
        }

        ss->currentMove = m;
        pos.makeMove(m, si);
        int score = -qsearch(pos, -beta, -alpha, ply + 1, ss + 1);
        pos.unmakeMove(m);

        if (stopped_) return 0;

        if (score > bestScore) {
            bestScore = score;
            if (score > alpha) {
                bestMove = m;
                alpha = score;
                if (score >= beta) break;
            }
        }
    }

    if (inCheck && moveCount == 0) return -VALUE_MATE + ply;   // checkmate

    TTBound bound = (bestScore >= beta) ? BOUND_LOWER
                  : (pvNode && bestScore > originalAlpha) ? BOUND_EXACT : BOUND_UPPER;
    TT.store(pos.key(), ply, bestScore, eval, bestMove, 0, bound);
    return bestScore;
}

// ============================================================
// Negamax alpha-beta
// ============================================================

int SearchThread::negamax(Position& pos, int alpha, int beta, int depth,
                           int ply, SearchStack* ss, bool cutNode) {
    const bool pvNode = (beta - alpha > 1);
    const bool root   = (ply == 0);

    pvLength_[ply] = ply;

    if (depth <= 0) return qsearch(pos, alpha, beta, ply, ss);

    nodes_++;
    if (checkStop()) return 0;

    const bool inCheck = ss->inCheck = pos.isInCheck();

    if (!root) {
        if (pos.isDraw()) return VALUE_DRAW;
        if (ply >= SearchStack::MAX_PLY - 1) return inCheck ? VALUE_DRAW : evaluate(pos);

        // Mate distance pruning: a shorter mate was already found elsewhere
        alpha = std::max(alpha, -VALUE_MATE + ply);
        beta  = std::min(beta,   VALUE_MATE - ply - 1);
        if (alpha >= beta) return alpha;
    }

    const Move excluded = ss->excludedMove;
    const Color us = pos.sideToMove();

    // ---- TT probe ----
    // (A singular-extension search of this same position with one move
    //  excluded produces a score for a different question, so it skips the
    //  TT entry of this position for both reading and writing.)
    int ttScore = VALUE_NONE, ttEval = VALUE_NONE, ttDepth = -1;
    Move ttMove = Move::none();
    TTBound ttBound = BOUND_NONE;
    bool ttHit = false;
    if (excluded.isNone()) {
        ttHit = TT.probe(pos.key(), ply, ttScore, ttEval, ttMove, ttDepth, ttBound);
        // The stored move has no piece information: validate it on this board
        ttMove = ttHit ? pos.resolveMove(ttMove) : Move::none();
        if (root && !ttMove.isNone() && !rootAllowed(ttMove)) ttMove = Move::none();
    }

    if (!pvNode && ttHit && ttDepth >= depth && pos.halfMoveClock() < 90) {
        if (ttBound == BOUND_EXACT) return ttScore;
        if (ttBound == BOUND_LOWER && ttScore >= beta)  return ttScore;
        if (ttBound == BOUND_UPPER && ttScore <= alpha) return ttScore;
    }

    // ---- Tablebase probe ----
    int maxScore = VALUE_INFINITE;
    int bestScore = -VALUE_INFINITE;
    if (!root && excluded.isNone()) {
        int tbScore; TTBound tbBound;
        if (probeTablebase(pos, ply, tbScore, tbBound)) {
            tbHits_++;
            if (tbBound == BOUND_EXACT
                || (tbBound == BOUND_LOWER ? tbScore >= beta : tbScore <= alpha)) {
                TT.store(pos.key(), ply, tbScore, VALUE_NONE, Move::none(), 100, tbBound);
                return tbScore;
            }
            if (pvNode) {
                if (tbBound == BOUND_LOWER) { bestScore = tbScore; alpha = std::max(alpha, tbScore); }
                else                        maxScore = tbScore;
            }
        }
    }

    // ---- Static eval ----
    int eval;
    if (inCheck) {
        eval = ss->staticEval = VALUE_NONE;
    } else if (!excluded.isNone()) {
        eval = ss->staticEval;   // computed by the enclosing search of this node
    } else {
        eval = ss->staticEval = (ttHit && ttEval != VALUE_NONE) ? ttEval : evaluate(pos);
        // A TT score of the right bound type is a better estimate than the static eval
        if (ttHit && !isDecisive(ttScore)
            && (ttBound == BOUND_EXACT
                || (ttBound == BOUND_LOWER && ttScore > eval)
                || (ttBound == BOUND_UPPER && ttScore < eval)))
            eval = ttScore;
    }

    const bool improving = !inCheck && ply >= 2
                         && (ss-2)->staticEval != VALUE_NONE
                         && ss->staticEval > (ss-2)->staticEval;

    // ---- Whole-node pruning (not in check, not PV) ----
    if (!pvNode && !inCheck && excluded.isNone() && !isDecisive(beta)) {

        // Reverse futility pruning
        if (depth <= 7 && eval - 75 * (depth - (improving ? 1 : 0)) >= beta && !isDecisive(eval))
            return eval;

        // Razoring: hopeless even after the best capture sequence
        if (depth <= 3 && eval + 150 + 200 * depth < alpha) {
            int score = qsearch(pos, alpha - 1, alpha, ply, ss);
            if (stopped_) return 0;
            if (score < alpha) return score;
        }

        // Null move pruning
        if (depth >= 3 && eval >= beta && ss->staticEval >= beta
            && pos.nonPawnMaterial(us) > 0
            && ply > 0 && !(ss-1)->currentMove.isNull()) {

            int R = 3 + depth / 4 + std::min((eval - beta) / 200, 3);
            StateInfo nullSi;
            ss->currentMove = Move::null();
            pos.makeNullMove(nullSi);
            int nullScore = -negamax(pos, -beta, -beta + 1, depth - R, ply + 1, ss + 1, !cutNode);
            pos.unmakeNullMove();
            if (stopped_) return 0;

            if (nullScore >= beta)
                return isDecisive(nullScore) ? beta : nullScore;
        }
    }

    // Internal iterative reduction: without a TT move this node is expensive
    // and probably unimportant — look at it one ply shallower first.
    if (depth >= 4 && ttMove.isNone() && excluded.isNone() && !inCheck) depth--;

    // ---- Move loop ----
    const Move prevMove = (ply > 0) ? (ss-1)->currentMove : Move::none();
    const Move counter  = (!prevMove.isNone() && !prevMove.isNull())
                        ? history.getCounter(prevMove.piece(), prevMove.to())
                        : Move::none();

    MovePicker mp(pos, ttMove, history.killers.get(ply, 0), history.killers.get(ply, 1),
                  counter, history, depth);

    Move bestMove  = Move::none();
    int  moveCount = 0;
    bool skipQuiets = false;
    StateInfo si;
    // With only king and pawns, "doing nothing" is often the losing move
    // (zugzwang), so move-count based pruning is switched off there.
    const bool canPrune = !root && !inCheck && pos.nonPawnMaterial(us) > 0;

    static constexpr int MAX_MOVES_TRACK = 48;
    Move quietsTried[MAX_MOVES_TRACK];
    Move capturesTried[MAX_MOVES_TRACK];
    int  quietCount = 0, captureCount = 0;

    Move m;
    while ((m = mp.next(skipQuiets)) != Move::none()) {
        if (m == excluded) continue;
        if (root && !rootAllowed(m)) continue;
        if (!root && !pos.isLegal(m)) continue;

        moveCount++;
        const bool isQuiet    = !m.isCapture() && !m.isPromotion();
        const bool givesCheck = pos.givesCheck(m);
        const int  histScore  = isQuiet ? history.getHistory(us, m.from(), m.to()) : 0;
        // A pawn arriving on the 6th or 7th rank changes the position as much
        // as a capture does; pruning or reducing it like a quiet move hides
        // promotion tactics until very high depth.
        const bool dangerous  = givesCheck
                             || (typeOf(m.piece()) == PAWN
                                 && (us == WHITE ? rankOf(m.to()) >= RANK_6 : rankOf(m.to()) <= RANK_3));

        // ---- Shallow-depth move pruning ----
        if (canPrune && bestScore > -TB_WIN_IN_MAX_PLY) {
            if (isQuiet && !dangerous) {
                // Late move pruning
                if (!pvNode && depth <= 8
                    && moveCount > (3 + depth * depth) / (improving ? 1 : 2)) {
                    skipQuiets = true;
                    continue;
                }
                // Futility pruning
                if (!pvNode && depth <= 6
                    && ss->staticEval + 100 + 90 * depth <= alpha) {
                    skipQuiets = true;
                    continue;
                }
                // Quiet move that drops material
                if (depth <= 8 && !pos.seeGe(m, -60 * depth)) continue;
            } else if (!isQuiet && !pvNode && depth <= 6
                       && !pos.seeGe(m, -25 * depth * depth)) {
                continue;
            }
        }

        // ---- Extensions ----
        int extension = 0;

        if (!root && depth >= 8 && m == ttMove && excluded.isNone()
            && ttDepth >= depth - 3 && ttBound != BOUND_UPPER
            && !isDecisive(ttScore) && ply < 2 * rootDepth_) {
            // Singular extension: if every other move is clearly worse than
            // the TT move, the TT move is forced — search it deeper.
            int singularBeta  = ttScore - 2 * depth;
            int singularDepth = (depth - 1) / 2;
            ss->excludedMove = m;
            int singularScore = negamax(pos, singularBeta - 1, singularBeta,
                                        singularDepth, ply, ss, cutNode);
            ss->excludedMove = Move::none();
            ss->inCheck = inCheck;
            if (stopped_) return 0;

            if (singularScore < singularBeta)
                extension = 1;
            else if (singularBeta >= beta)
                return singularBeta;          // multi-cut: several moves beat beta
            else if (ttScore >= beta)
                extension = -1;
        } else if (givesCheck && ply < 2 * rootDepth_
                   && (depth <= 6 || pos.seeGe(m, 0))) {
            extension = 1;                    // check extension
        }

        // ---- Make move ----
        ss->currentMove = m;
        pos.makeMove(m, si);

        int newDepth = depth - 1 + extension;
        int score = -VALUE_INFINITE;

        // ---- Late move reductions ----
        if (depth >= 3 && moveCount > (pvNode ? 4 : 2) && isQuiet) {
            int R = LMR[std::min(63, depth)][std::min(63, moveCount)];
            R -= pvNode ? 1 : 0;
            R += cutNode ? 1 : 0;
            R -= dangerous ? 1 : 0;
            R -= inCheck ? 1 : 0;
            R -= std::clamp(histScore / 5000, -2, 2);

            int reduced = std::clamp(newDepth - R, 1, newDepth);
            score = -negamax(pos, -alpha - 1, -alpha, reduced, ply + 1, ss + 1, true);

            if (score > alpha && reduced < newDepth)
                score = -negamax(pos, -alpha - 1, -alpha, newDepth, ply + 1, ss + 1, !cutNode);
        } else if (!pvNode || moveCount > 1) {
            score = -negamax(pos, -alpha - 1, -alpha, newDepth, ply + 1, ss + 1, !cutNode);
        }

        // PV search: full window for the first move, or a re-search
        if (pvNode && (moveCount == 1 || score > alpha))
            score = -negamax(pos, -beta, -alpha, newDepth, ply + 1, ss + 1, false);

        pos.unmakeMove(m);

        if (stopped_) return 0;

        if (score > bestScore) {
            bestScore = score;

            if (score > alpha) {
                bestMove = m;
                alpha = score;
                if (pvNode) updatePV(m, ply);
                if (root) { rootBestMove_ = m; rootBestScore_ = score; }

                if (score >= beta) {
                    updateHistories(pos, m, depth, ply, ss,
                                    quietsTried, quietCount, capturesTried, captureCount);
                    break;
                }
            }
        }

        if (isQuiet) { if (quietCount < MAX_MOVES_TRACK) quietsTried[quietCount++] = m; }
        else if (m.isCapture()) { if (captureCount < MAX_MOVES_TRACK) capturesTried[captureCount++] = m; }
    }

    // ---- Checkmate / stalemate ----
    if (moveCount == 0) {
        if (!excluded.isNone()) return alpha;      // only the excluded move exists
        return inCheck ? -VALUE_MATE + ply : VALUE_DRAW;
    }

    bestScore = std::min(bestScore, maxScore);

    if (excluded.isNone()) {
        TTBound bound = (bestScore >= beta) ? BOUND_LOWER
                      : (pvNode && !bestMove.isNone()) ? BOUND_EXACT : BOUND_UPPER;
        TT.store(pos.key(), ply, bestScore, ss->staticEval, bestMove, depth, bound);
    }
    return bestScore;
}

// ============================================================
// History update on cutoff
// ============================================================

void SearchThread::updateHistories(const Position& pos, Move bestMove, int depth, int ply,
                                    SearchStack* ss, const Move* quiets, int quietCount,
                                    const Move* captures, int captureCount) {
    const int bonus = std::min(300 * depth - 250, 2400);
    const int malus = -bonus;
    const Color us = pos.sideToMove();

    const Move prevMove1 = (ply > 0) ? (ss-1)->currentMove : Move::none();
    const Move prevMove2 = (ply > 1) ? (ss-2)->currentMove : Move::none();

    if (bestMove.isCapture()) {
        history.updateCapture(bestMove.piece(), bestMove.to(), typeOf(bestMove.captured()), bonus);
    } else if (!bestMove.isPromotion()) {
        history.updateQuiet(us, bestMove.from(), bestMove.to(),
                            bestMove.piece(), prevMove1, prevMove2, bonus);
        for (int i = 0; i < quietCount; i++) {
            Move m = quiets[i];
            history.updateQuiet(us, m.from(), m.to(), m.piece(), prevMove1, prevMove2, malus);
        }
        history.updateKiller(ply, bestMove);
        if (!prevMove1.isNone() && !prevMove1.isNull())
            history.updateCounter(prevMove1.piece(), prevMove1.to(), bestMove);
    }

    // Captures that were tried first and did not refute the position
    for (int i = 0; i < captureCount; i++) {
        Move m = captures[i];
        history.updateCapture(m.piece(), m.to(), typeOf(m.captured()), malus);
    }
}

// ============================================================
// Iterative deepening
// ============================================================

SearchResult SearchThread::search(Position& pos, const SearchLimits& limits,
                                   const TimeManager& tm, std::atomic<bool>& stop) {
    stop_    = &stop;
    tm_      = &tm;
    limits_  = &limits;
    nodes_   = 0;
    tbHits_  = 0;
    stopped_ = false;

    clearPV();
    history.killers.clear();

    // Per-ply search state.  Static storage keeps it off the call stack.
    static thread_local SearchStack stack[SearchStack::MAX_PLY + 8];
    SearchStack* ss = stack + 4;
    for (int i = -4; i < SearchStack::MAX_PLY + 4; i++) {
        (ss+i)->ply = i;
        (ss+i)->currentMove = Move::none();
        (ss+i)->excludedMove = Move::none();
        (ss+i)->staticEval = VALUE_NONE;
        (ss+i)->inCheck = false;
        (ss+i)->ttPv = false;
    }

    SearchResult result;

    // ---- Root move list (legal moves, filtered by "searchmoves") ----
    rootMoves_.clear();
    {
        MoveList list;
        generateAllMoves(pos, list);
        for (int i = 0; i < list.size; i++) {
            Move m = list.moves[i];
            if (!pos.isLegal(m)) continue;
            if (!limits.searchMoves.empty()
                && std::find(limits.searchMoves.begin(), limits.searchMoves.end(), moveName(m))
                   == limits.searchMoves.end())
                continue;
            rootMoves_.push_back(m);
        }
    }
    if (rootMoves_.empty()) return result;       // mate, stalemate or nothing allowed

    result.bestMove = rootMoves_[0];             // fallback if depth 1 is interrupted

    // ---- Syzygy DTZ probe at root ----
    // With few enough pieces the tablebase gives the best move directly.
    // tb_probe_root is not thread-safe; it is only called here.
    if (Syzygy::MaxPieces > 0
        && popcount(pos.pieces()) >= 2
        && popcount(pos.pieces()) <= Syzygy::MaxPieces
        && pos.castlingRights() == 0)
    {
        int tbScore = VALUE_NONE;
        Move tbMove = Syzygy::probeRoot(pos, tbScore);
        if (!tbMove.isNone() && rootAllowed(tbMove)) {
            if (id_ == 0) {
                std::cout << "info depth 0 score cp " << tbScore
                          << " nodes 1 pv " << moveName(tbMove) << "\n";
                std::cout.flush();
            }
            result.bestMove = tbMove;
            result.score    = tbScore;
            result.nodes    = 1;
            return result;
        }
    }

    const int maxDepth = (limits.depth > 0) ? std::min(limits.depth, 100) : 100;
    int prevScore = 0;

    for (int depth = 1; depth <= maxDepth; depth++) {
        rootDepth_     = depth;
        rootBestMove_  = Move::none();
        int score;

        if (depth < 5) {
            score = negamax(pos, -VALUE_INFINITE, VALUE_INFINITE, depth, 0, ss, false);
        } else {
            int delta = ASPIRATION_DELTA;
            int alpha = std::max(-VALUE_INFINITE, prevScore - delta);
            int beta  = std::min( VALUE_INFINITE, prevScore + delta);

            while (true) {
                score = negamax(pos, alpha, beta, depth, 0, ss, false);
                if (stopped_) break;

                if (score <= alpha) {
                    beta  = (alpha + beta) / 2;
                    alpha = std::max(-VALUE_INFINITE, score - delta);
                } else if (score >= beta) {
                    beta  = std::min(VALUE_INFINITE, score + delta);
                } else {
                    break;
                }
                delta += delta / 2 + 5;
                if (delta > 600) { alpha = -VALUE_INFINITE; beta = VALUE_INFINITE; }
            }
        }

        if (stopped_) {
            // The iteration was cut short.  A root move that already beat the
            // previous best inside this deeper search is still a real
            // improvement (the previous best is always searched first).
            if (depth > 1 && !rootBestMove_.isNone() && rootBestScore_ > -TB_WIN_IN_MAX_PLY) {
                result.bestMove   = rootBestMove_;
                result.ponderMove = Move::none();
                result.score      = rootBestScore_;
            }
            break;
        }

        prevScore = score;

        if (pvLength_[0] > 0 && rootAllowed(pvTable_[0][0])) {
            result.bestMove   = pvTable_[0][0];
            result.ponderMove = (pvLength_[0] > 1) ? pvTable_[0][1] : Move::none();
        } else if (!rootBestMove_.isNone()) {
            result.bestMove   = rootBestMove_;
            result.ponderMove = Move::none();
        }
        result.depth = depth;
        result.score = score;

        if (id_ == 0)
            Search::printInfo(depth, score, nodes_, tm.elapsed(),
                              TT.hashFull(), pvTable_[0], pvLength_[0]);

        // A forced mate has been found and confirmed — no need to look deeper
        if (std::abs(score) >= MATE_IN_MAX_PLY && depth >= 2 * (VALUE_MATE - std::abs(score)) + 4)
            break;

        // Only one legal reply: play it
        if (rootMoves_.size() == 1 && depth >= 2 && !limits.infinite && limits.depth == 0) break;

        if (id_ == 0 && tm.shouldStopOptimal() && depth >= 4) break;
    }

    result.nodes = nodes_;
    return result;
}

// ============================================================
// Global search state
// ============================================================

namespace Search {

static std::atomic<bool> stopFlag_{false};
static SearchThread mainThread_;

void init() {
    initLMR();
    TT.resize(64); // default 64MB
    mainThread_.init(0);
}

void resizeTT(size_t mb) {
    TT.resize(mb);
}

void clearHistory() {
    mainThread_.history.clear();
}

void printInfo(int depth, int score, int64_t nodes, int64_t ms, int hashfull,
               const Move* pv, int pvLen) {
    std::cout << "info depth " << depth;

    if (std::abs(score) >= MATE_IN_MAX_PLY) {
        int mateIn = (score > 0)
                   ? (VALUE_MATE - score + 1) / 2
                   : -(VALUE_MATE + score) / 2;
        std::cout << " score mate " << mateIn;
    } else {
        std::cout << " score cp " << score;
    }

    int64_t nps = ms > 0 ? nodes * 1000 / ms : 0;
    std::cout << " nodes " << nodes
              << " nps "   << nps
              << " time "  << ms
              << " hashfull " << hashfull;

    if (pvLen > 0) {
        std::cout << " pv";
        for (int i = 0; i < pvLen; i++)
            std::cout << " " << moveName(pv[i]);
    }
    std::cout << "\n";
    std::cout.flush();
}

SearchResult go(Position& pos, const SearchLimits& limits) {
    stopFlag_.store(false);

    TT.newSearch();

    TimeManager tm;
    tm.infinite = limits.infinite || limits.ponder
               || (limits.movetime == 0 && limits.wtime == 0 && limits.btime == 0
                   && (limits.depth > 0 || limits.nodes > 0));
    if (!tm.infinite) {
        if (limits.movetime > 0) {
            tm.init(0, 0, 0, 0, 0, pos.sideToMove() == WHITE, limits.movetime);
        } else {
            tm.init(limits.wtime, limits.btime, limits.winc, limits.binc,
                    limits.movestogo, pos.sideToMove() == WHITE, 0);
        }
    }
    tm.startTime = Clock::now();

    return mainThread_.search(pos, limits, tm, stopFlag_);
}

void stop() {
    stopFlag_.store(true);
}

} // namespace Search
