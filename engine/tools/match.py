#!/usr/bin/env python3
"""Tiny engine-vs-engine match runner (UCI).

Plays two UCI engines against each other from random openings, each opening
twice with colours swapped, and reports the score.  Comparing a new build
against the previous one this way measures whether a change gained strength:

    pip install chess
    python3 tools/match.py --a build/chess_engine --b /path/to/old_engine --pairs 25 --movetime 200

--movetime N    milliseconds per move (a negative value means "N nodes per move",
                which makes results independent of machine load)
--fens FILE     play from the positions in FILE (one FEN per line) instead
--aopt/--bopt   extra UCI commands for engine A / B, e.g.
                --aopt "setoption name SyzygyPath value /path/to/syzygy"

Engine crashes and illegal moves are reported as losses and listed at the end.
"""
import subprocess, sys, threading, random, time, argparse, json
import chess

class Eng:
    def __init__(self, path, opts=()):
        self.path = path
        self.p = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, bufsize=1)
        self.send("uci"); self.wait("uciok")
        for o in opts: self.send(o)
        self.send("isready"); self.wait("readyok")
    def send(self, s):
        self.p.stdin.write(s + "\n"); self.p.stdin.flush()
    def wait(self, tok):
        while True:
            l = self.p.stdout.readline()
            if l == "": raise RuntimeError("engine died: %s (rc=%s)" % (self.path, self.p.poll()))
            if l.startswith(tok): return l.strip()
    def newgame(self):
        self.send("ucinewgame"); self.send("isready"); self.wait("readyok")
    def go(self, moves, movetime, fen=None, legal=None):
        pos = ("position fen " + fen) if fen else "position startpos"
        if moves: pos += " moves " + " ".join(moves)
        self.send(pos)
        lim = ("nodes %d" % -movetime) if movetime < 0 else ("movetime %d" % movetime)
        self.send("go " + lim + ((" searchmoves " + " ".join(legal)) if legal else ""))
        return self.wait("bestmove").split()[1]
    def quit(self):
        try: self.send("quit"); self.p.wait(timeout=2)
        except Exception: self.p.kill()

def play(white, black, opening, movetime, fen=None, maxplies=300):
    board = chess.Board(fen) if fen else chess.Board()
    moves = []
    for u in opening:
        board.push_uci(u); moves.append(u)
    white.newgame(); black.newgame()
    while True:
        if board.is_checkmate(): return ("0-1" if board.turn else "1-0"), "mate", len(moves)
        if board.is_stalemate() or board.is_insufficient_material(): return "1/2-1/2", "draw", len(moves)
        if board.can_claim_threefold_repetition(): return "1/2-1/2", "3fold", len(moves)
        if board.can_claim_fifty_moves(): return "1/2-1/2", "50move", len(moves)
        if len(moves) >= maxplies: return "1/2-1/2", "maxplies", len(moves)
        e = white if board.turn else black
        try:
            mv = e.go(moves, movetime, fen, [m.uci() for m in board.legal_moves])
        except RuntimeError as ex:
            return ("0-1" if board.turn else "1-0"), "CRASH " + str(ex), len(moves)
        try:
            m = chess.Move.from_uci(mv)
            if m not in board.legal_moves: raise ValueError
        except Exception:
            return ("0-1" if board.turn else "1-0"), "ILLEGAL %s in %s" % (mv, board.fen()), len(moves)
        board.push(m); moves.append(mv)

def openings(n, seed, plies=6):
    rng = random.Random(seed); out = []
    while len(out) < n:
        b = chess.Board(); line = []
        for _ in range(plies):
            ms = list(b.legal_moves)
            m = rng.choice(ms); b.push(m); line.append(m.uci())
        if not b.is_game_over() and not b.is_check(): out.append(line)
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--a"); ap.add_argument("--b")
    ap.add_argument("--pairs", type=int, default=20)
    ap.add_argument("--movetime", type=int, default=150)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--conc", type=int, default=2)
    ap.add_argument("--fens", default=None)
    ap.add_argument("--aopt", action="append", default=[])
    ap.add_argument("--bopt", action="append", default=[])
    a = ap.parse_args()
    if a.fens:
        jobs = [(None, f.strip()) for f in open(a.fens) if f.strip()]
    else:
        jobs = [(o, None) for o in openings(a.pairs, a.seed)]
    tasks = []
    for i, (o, f) in enumerate(jobs):
        tasks.append((i, o or [], f, True)); tasks.append((i, o or [], f, False))
    lock = threading.Lock(); res = {"A": 0, "B": 0, "D": 0}; notes = []
    def worker():
        while True:
            with lock:
                if not tasks: return
                i, o, f, a_white = tasks.pop(0)
            ea, eb = Eng(a.a, a.aopt), Eng(a.b, a.bopt)
            r, why, n = play(ea if a_white else eb, eb if a_white else ea, o, a.movetime, f)
            ea.quit(); eb.quit()
            with lock:
                if r == "1/2-1/2": k = "D"
                elif (r == "1-0") == a_white: k = "A"
                else: k = "B"
                res[k] += 1
                if why.startswith(("CRASH", "ILLEGAL")) or a.fens: notes.append((i, a_white, r, why, n))
                tot = res["A"] + res["B"] + res["D"]
                print("game %3d  A=%s  %-7s %-9s plies=%3d   | A %d  B %d  D %d" %
                      (tot, "W" if a_white else "B", r, why[:40], n, res["A"], res["B"], res["D"]), flush=True)
    ths = [threading.Thread(target=worker) for _ in range(a.conc)]
    [t.start() for t in ths]; [t.join() for t in ths]
    tot = sum(res.values()); sc = (res["A"] + 0.5 * res["D"]) / max(tot, 1)
    print("FINAL A(%s) +%d -%d =%d  score %.1f%%" % (a.a, res["A"], res["B"], res["D"], 100 * sc))
    for x in notes: print("NOTE", x)
main()
